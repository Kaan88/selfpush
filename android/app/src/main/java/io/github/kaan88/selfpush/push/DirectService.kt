package io.github.kaan88.selfpush.push

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.crypto.json
import io.github.kaan88.selfpush.net.WsMessage
import io.github.kaan88.selfpush.net.http
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * Opt-in fallback when no UnifiedPush distributor is installed: a foreground service holding the
 * same WebSocket as the browser extension (protocol §3).
 */
class DirectService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var loop: Job? = null
    private val app get() = application as App

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val n = Notifications.builder(this, Notifications.CH_DIRECT)
            .setContentTitle("selfpush is connected")
            .setContentText("Direct connection to the relay")
            .setOngoing(true)
            .setContentIntent(Notifications.openApp(this))
            .build()
        try {
            ServiceCompat.startForeground(this, Notifications.ID_DIRECT, n,
                if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
        } catch (e: Exception) {
            Log.w(TAG, "cannot start foreground", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (!app.store.directConnection || app.store.token == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (loop?.isActive != true) loop = scope.launch { run() }
        return START_STICKY
    }

    private suspend fun run() {
        var backoff = 1_000L
        while (app.store.directConnection && app.store.token != null) {
            val closed = Channel<Int>(1)
            var opened = false
            val ws = http.newWebSocket(app.api.wsRequest(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    opened = true
                    app.scope.launch { runCatching { app.handler.catchUp() } }
                    app.pairingRequests.refreshAsync(notify = true)
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (text == "pong") return
                    val m = try { json.decodeFromString(WsMessage.serializer(), text) } catch (e: Exception) { return }
                    when (m.t) {
                        "push" -> m.push?.let { p -> app.scope.launch { runCatching { app.handler.handle(p, copy = true) } } }
                        "delete" -> m.id?.let { app.handler.onDeleted(it) }
                        "pair" -> app.pairingRequests.wakeAsync()
                        "key" -> app.scope.launch { runCatching { app.handler.catchUp() } }
                    }
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { closed.trySend(code) }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    closed.trySend(response?.code ?: -1)
                }
            })
            // Ping every 20 s until the socket closes.
            var code: Int? = null
            while (code == null) {
                code = withTimeoutOrNull(20_000) { closed.receive() }
                if (code == null && !ws.send("ping")) break
            }
            ws.cancel()
            if (code == 4001 || code == 401) {
                // Revoked: the next API call gets 401 and clears credentials.
                runCatching { app.api.devices() }
            }
            if (opened) backoff = 1_000L
            delay(backoff)
            backoff = minOf(backoff * 2, 30_000L)
        }
        stopSelf()
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "selfpush-ws"
        fun intent(ctx: Context) = Intent(ctx, DirectService::class.java)
        fun start(ctx: Context) {
            try { ContextCompat.startForegroundService(ctx, intent(ctx)) } catch (e: Exception) { Log.w(TAG, "start failed", e) }
        }
        fun stop(ctx: Context) { ctx.stopService(intent(ctx)) }
    }
}
