package io.github.kaan88.selfpush.push

import android.util.Log
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.net.UnauthorizedException
import io.github.kaan88.selfpush.net.UpSub
import io.github.kaan88.selfpush.work.FetchWorker
import kotlinx.coroutines.launch
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * UnifiedPush callbacks. The connector decrypts the RFC 8291 body for us
 * (it generated the p256dh/auth keys that we send to the relay).
 */
class UpService : PushService() {
    private val app get() = application as App

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet
        if (keys == null) {
            Log.w(TAG, "endpoint without Web Push keys; ignoring")
            return
        }
        val sub = UpSub(endpoint.url, keys.pubKey, keys.auth)
        app.scope.launch {
            try {
                app.api.setWebPush(sub)
                app.store.upEndpoint = endpoint.url
                app.store.wakeMode = "unifiedpush"
            } catch (e: Exception) {
                Log.w(TAG, "PATCH unifiedPush failed", e)
            }
        }
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) {
            Log.w(TAG, "undecrypted UnifiedPush message dropped")
            return
        }
        val wake = try { parseWake(message.content) } catch (e: Exception) { return }
        if (wake.t == "pair") {
            app.pairingRequests.wakeAsync()
            return
        }
        if (wake.t == "key") {
            // A device rolled a new key: catch-up opens it first.
            app.scope.launch { runCatching { app.handler.catchUp() }.onFailure { FetchWorker.enqueue(app, null) } }
            return
        }
        val id = wake.pushId ?: return
        app.scope.launch {
            try {
                app.handler.fetchAndHandle(id)
            } catch (e: UnauthorizedException) {
                // credentials cleared by Api
            } catch (e: Exception) {
                Log.w(TAG, "fetch $id failed, retrying in WorkManager", e)
                FetchWorker.enqueue(app, id)
            }
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        Log.w(TAG, "UnifiedPush registration failed: $reason")
    }

    override fun onUnregistered(instance: String) {
        app.store.upEndpoint = null
        if (app.store.token == null || app.store.wakeMode != "unifiedpush") return
        app.store.wakeMode = "none"
        app.scope.launch { runCatching { app.api.setWebPush(null) } }
    }

    private companion object { const val TAG = "selfpush-up" }
}
