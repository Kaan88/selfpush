package io.github.kaan88.selfpush.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.github.kaan88.selfpush.Account
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.crypto.Pairing
import io.github.kaan88.selfpush.crypto.PairingCrypto
import io.github.kaan88.selfpush.crypto.WebPush
import io.github.kaan88.selfpush.crypto.b64urlDecode
import io.github.kaan88.selfpush.crypto.b64urlEncode
import io.github.kaan88.selfpush.net.Api
import io.github.kaan88.selfpush.net.HttpException
import io.github.kaan88.selfpush.net.PairDetails
import io.github.kaan88.selfpush.net.PairRequest
import io.github.kaan88.selfpush.net.UnauthorizedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.security.interfaces.ECPublicKey

internal class PairingViewModel : ViewModel() {
    sealed interface Screen {
        data class Joining(val code: String? = null) : Screen
        data class Approving(val name: String, val code: String? = null, val sending: Boolean = false) : Screen
        data class Finished(val message: String, val paired: Boolean = false) : Screen
        data object Cancelling : Screen
    }

    private data class Request(val api: Api.PairApi, val id: String, val expires: Long)

    private val app get() = App.instance
    private val current = MutableStateFlow<Screen?>(null)
    val screen = current.asStateFlow()
    private var owned: Request? = null
    private var job: Job? = null
    private var approval: CompletableDeferred<Unit>? = null

    fun join() {
        start(Screen.Joining(), ::join)
    }

    private suspend fun join(api: Api.PairApi): Screen.Finished {
        val keys = WebPush.generateKeyPair()
        val pub = WebPush.rawPublic(keys.public as ECPublicKey)
        val commit = b64urlEncode(PairingCrypto.commit(pub))
        val request = withContext(NonCancellable) {
            val created = api.create(commit, Account.deviceName())
            Request(api, created.id, created.expires).also { owned = it }
        }
        val accepted = poll(request) { it.state == "accepted" }
        require(accepted.commit == commit) { "Pairing commitment changed" }
        val approver = requireNotNull(accepted.approverPub) { "Missing approver public key" }
        val approverPub = b64urlDecode(approver)
        val key = PairingCrypto.deriveKey(keys.private, approverPub)
        val encoded = b64urlEncode(pub)
        post(request, "accepted", { api.reveal(request.id, encoded) }) {
            (it.state == "revealed" || it.state == "done") && it.newPub == encoded && it.approverPub == approver
        }
        current.value = Screen.Joining(PairingCrypto.checkCode(pub, approverPub))
        val done = poll(request) { it.state == "done" }
        require(done.commit == commit && done.approverPub == approver) { "Pairing keys changed" }
        val sharedKey = PairingCrypto.open(key, request.id, requireNotNull(done.box))
        if (!api.isCurrent()) throw UnauthorizedException()
        val relay = requireNotNull(app.store.server)
        applyPairing(Pairing(relay, sharedKey))
        owned = null
        app.scope.launch { runCatching { delete(request) } }
        return Screen.Finished("Paired", paired = true)
    }

    fun accept(summary: PairRequest) {
        start(Screen.Approving(summary.name)) { api -> accept(api, summary) }
    }

    private suspend fun accept(api: Api.PairApi, summary: PairRequest): Screen.Finished {
        val sharedKey = requireNotNull(app.store.key) { "No encryption key" }
        val request = Request(api, summary.id, summary.expires)
        val waiting = api.get(request.id)
        require(waiting.state == "waiting") { "Another device already accepted this request" }
        // Pin the commitment before the relay learns this approver's public key.
        val commitment = b64urlDecode(waiting.commit)
        require(commitment.size == 32) { "Invalid pairing commitment" }
        val keys = WebPush.generateKeyPair()
        val pub = WebPush.rawPublic(keys.public as ECPublicKey)
        val encoded = b64urlEncode(pub)
        withContext(NonCancellable) {
            post(request, "waiting", { api.accept(request.id, encoded) }) {
                (it.state == "accepted" || it.state == "revealed") && it.approverPub == encoded
            }
            owned = request
        }
        app.pairingRequests.refreshAsync()
        val revealed = poll(request) { it.state == "revealed" }
        val requester = b64urlDecode(requireNotNull(revealed.newPub) { "Missing new device public key" })
        require(revealed.commit == waiting.commit && revealed.approverPub == encoded &&
            PairingCrypto.commit(requester).contentEquals(commitment)) { "Pairing commitment did not match" }
        val key = PairingCrypto.deriveKey(keys.private, requester)
        val code = PairingCrypto.checkCode(requester, pub)
        val decision = CompletableDeferred<Unit>()
        approval = decision
        current.value = Screen.Approving(summary.name, code)
        if (withTimeoutOrNull((request.expires - System.currentTimeMillis()).coerceAtLeast(0)) { decision.await() } == null) {
            throw HttpException(404, "Pairing request expired")
        }
        current.value = Screen.Approving(summary.name, code, sending = true)
        val box = PairingCrypto.seal(key, request.id, sharedKey)
        post(request, "revealed", { api.approve(request.id, box) }) { it.state == "done" && it.box == box }
        owned = null
        return Screen.Finished("Approved")
    }

    fun approve() {
        approval?.complete(Unit)
    }

    fun cancel() {
        if (current.value == null || current.value == Screen.Cancelling) return
        val active = job
        if (current.value is Screen.Finished) {
            current.value = null
            return
        }
        current.value = Screen.Cancelling
        job = viewModelScope.launch {
            active?.cancelAndJoin()
            try {
                deleteOwned()
                current.value = null
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                current.value = Screen.Finished("Couldn't cancel pairing: ${errorMessage(e)}")
            } finally {
                app.pairingRequests.refreshAsync()
            }
        }
    }

    private fun start(initial: Screen, exchange: suspend (Api.PairApi) -> Screen) {
        if (current.value != null) return
        current.value = initial
        job = viewModelScope.launch {
            try {
                current.value = exchange(app.api.pairing() ?: throw UnauthorizedException())
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                try {
                    deleteOwned()
                } catch (cleanup: CancellationException) {
                    throw cleanup
                } catch (_: Exception) {
                    // The relay expires requests even when cleanup cannot reach it.
                }
                current.value = Screen.Finished(errorMessage(e))
            } finally {
                approval = null
                app.pairingRequests.refreshAsync()
            }
        }
    }

    private suspend fun deleteOwned() {
        val request = owned ?: return
        owned = null
        delete(request)
    }

    private suspend fun delete(request: Request) {
        for (attempt in 0..1) {
            try {
                request.api.delete(request.id)
                return
            } catch (e: IOException) {
                if (e is HttpException && e.code == 404) return
                if (attempt == 1 || !canRetry(e)) throw e
            }
        }
    }

    override fun onCleared() {
        val active = job
        app.scope.launch {
            active?.cancelAndJoin()
            runCatching { deleteOwned() }
        }
    }

    private suspend fun poll(request: Request, ready: (PairDetails) -> Boolean): PairDetails {
        val wakes = app.pairingRequests.wakes
        while (System.currentTimeMillis() < request.expires) {
            val lastWake = wakes.value
            val details = try { request.api.get(request.id) } catch (e: IOException) {
                if (!canRetry(e)) throw e
                null
            }
            if (details != null && ready(details)) return details
            val remaining = request.expires - System.currentTimeMillis()
            withTimeoutOrNull(minOf(2_000L, remaining)) { wakes.first { it != lastWake } }
        }
        throw HttpException(404, "Pairing request expired")
    }

    /** Check a failed response before retrying a state transition. */
    private suspend fun post(
        request: Request,
        from: String,
        send: suspend () -> Unit,
        applied: (PairDetails) -> Boolean,
    ) {
        for (attempt in 0..1) {
            try {
                send()
                return
            } catch (e: IOException) {
                val retryable = canRetry(e)
                if (!retryable && (e !is HttpException || e.code != 409)) throw e
                val details = request.api.get(request.id)
                if (applied(details)) return
                if (attempt == 1 || !retryable || details.state != from) throw e
            }
        }
    }

    private fun canRetry(e: IOException) =
        e !is UnauthorizedException && (e !is HttpException || e.code >= 500)

    private fun errorMessage(e: Exception): String = when {
        e is HttpException && e.code == 404 -> "The pairing request expired or was cancelled."
        e is HttpException && e.code == 409 -> "The pairing request is no longer in the expected state."
        else -> e.message ?: "Pairing failed."
    }
}
