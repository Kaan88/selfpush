package io.github.kaan88.selfpush.push

import android.util.Log
import androidx.core.app.NotificationCompat
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.net.HttpException
import io.github.kaan88.selfpush.net.PairRequest
import io.github.kaan88.selfpush.net.UnauthorizedException
import io.github.kaan88.selfpush.work.FetchWorker
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

class PairingRequests(private val app: App) {
    private val lock = Mutex()
    private val waiting = MutableStateFlow<List<PairRequest>>(emptyList())
    val requests = waiting.asStateFlow()
    private val wakeCount = MutableStateFlow(0L)
    val wakes = wakeCount.asStateFlow()
    private var notifiedId: String? = null
    private var expiration: Job? = null

    init {
        app.scope.launch {
            app.store.signedIn.collect { signedIn ->
                if (!signedIn) lock.withLock { publish(emptyList(), notify = false) }
            }
        }
    }

    suspend fun refresh(notify: Boolean) = lock.withLock {
        val api = app.api.pairing()
        if (api == null || app.store.key == null) {
            publish(emptyList(), notify = false)
            return@withLock
        }
        val list = try {
            api.list()
        } catch (e: HttpException) {
            if (e.code != 404) throw e
            emptyList() // Relay predating approve-to-pair.
        }
        if (api.isCurrent()) publish(list, notify)
    }

    fun signalWake() {
        wakeCount.update { it + 1 }
    }

    fun wakeAsync() {
        signalWake()
        refreshAsync(notify = true)
    }

    fun refreshAsync(notify: Boolean = false) {
        app.scope.launch {
            try {
                refresh(notify)
            } catch (e: CancellationException) {
                throw e
            } catch (_: UnauthorizedException) {
                // Api has cleared the revoked credentials.
            } catch (e: Exception) {
                Log.w("selfpush-pair", "Could not refresh pairing requests", e)
                if (notify) FetchWorker.enqueuePair(app)
            }
        }
    }

    private fun publish(list: List<PairRequest>, notify: Boolean) {
        val now = System.currentTimeMillis()
        val active = list.filter { it.state == "waiting" && it.expires > now }.sortedByDescending { it.created }
        waiting.value = active
        val first = active.firstOrNull()
        if (first == null || notifiedId != null && notifiedId != first.id) {
            Notifications.cancel(app, Notifications.ID_PAIR)
            notifiedId = null
        }
        if (notify && first != null && notifiedId != first.id) {
            val notification = Notifications.builder(app, Notifications.CH_PAIR)
                .setContentTitle("New device wants to join")
                .setContentText(first.name)
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setTimeoutAfter(first.expires - now)
                .setContentIntent(Notifications.openApp(app))
                .setAutoCancel(true)
                .build()
            Notifications.show(app, Notifications.ID_PAIR, notification)
            notifiedId = first.id
        }
        expiration?.cancel()
        expiration = active.minOfOrNull { it.expires }?.let { next ->
            app.scope.launch {
                delay(next - now)
                lock.withLock { publish(waiting.value, notify = false) }
            }
        }
    }
}
