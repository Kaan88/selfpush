package io.github.kaan88.selfpush.push

import android.content.ClipData
import android.content.ClipboardManager
import androidx.core.app.NotificationCompat
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.KeyRoller
import io.github.kaan88.selfpush.crypto.KeyRotation
import io.github.kaan88.selfpush.crypto.Payload
import io.github.kaan88.selfpush.crypto.WrongKeyException
import io.github.kaan88.selfpush.crypto.openPayload
import io.github.kaan88.selfpush.data.HistoryItem
import io.github.kaan88.selfpush.net.Device
import io.github.kaan88.selfpush.net.Push
import io.github.kaan88.selfpush.work.DownloadWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * Turns pushes from any source (UnifiedPush wake-up, direct WebSocket, catch-up) into
 * history entries, clipboard writes, notifications and downloads. Dedupes by push id.
 */
class PushHandler(private val app: App) {
    private val mutex = Mutex()
    @Volatile private var deviceNames: Map<String, String> = emptyMap()

    fun rememberDevices(list: List<Device>) { deviceNames = list.associate { it.id to it.name } }
    fun deviceName(id: String) = deviceNames[id]

    /** Called with a push id from a UnifiedPush message. */
    suspend fun fetchAndHandle(id: String) {
        if (app.history.contains(id)) return
        handle(app.api.push(id), copy = true)
    }

    /** `GET /api/pushes?since=` loop. Only the newest note/link is copied to the clipboard. */
    suspend fun catchUp() {
        if (app.store.token == null) return
        // New keys first, so pushes sent after a key rotation decrypt.
        KeyRoller.sync()
        if (deviceNames.isEmpty()) runCatching { rememberDevices(app.api.devices()) }
        while (true) {
            val list = app.api.pushesSince(app.store.lastSeen)
            if (list.isEmpty()) return
            val me = app.store.deviceId
            val copyId = list.lastOrNull { it.sender != me && it.file_id == null }?.id
            for (p in list) handle(p, copy = p.id == copyId)
            if (list.size < 500) return
        }
    }

    fun onDeleted(id: String) {
        app.history.remove(id)
        Notifications.cancel(app, Notifications.idFor(id))
    }

    suspend fun handle(push: Push, copy: Boolean) = mutex.withLock {
        val store = app.store
        if (push.created > store.lastSeen) store.lastSeen = push.created
        if (app.history.contains(push.id)) return@withLock
        val outgoing = push.sender == store.deviceId
        val ring = store.keyring
        if (ring.isEmpty()) return@withLock
        // Current key first, then keys from before a rotation; remember which one opened it (files need the same).
        var used: ByteArray? = null
        val payload: Payload? = ring.firstNotNullOfOrNull { k ->
            try {
                openPayload(k, push.envelope).also { used = k }
            } catch (e: WrongKeyException) {
                null
            } catch (e: Exception) {
                null // malformed JSON from a newer client: keep it in history as undecryptable
            }
        }
        if (payload != null) store.setWrongKey(false)
        val keyId = used?.takeIf { !it.contentEquals(ring[0]) }?.let { KeyRotation.keyId(it) }
        app.history.add(HistoryItem(push.id, push.created, push.sender, outgoing, payload, keyId = keyId))
        if (outgoing) return@withLock
        if (payload == null) {
            store.setWrongKey(true)
            Notifications.show(app, Notifications.ID_WRONG_KEY,
                Notifications.builder(app, Notifications.CH_ALERT)
                    .setContentTitle("Can't decrypt a push")
                    .setContentText("Wrong key – re-pair this phone with a pairing code.")
                    .setContentIntent(Notifications.openApp(app)).setAutoCancel(true).build())
            return@withLock
        }
        deliver(push, payload, copy, keyId)
    }

    private suspend fun deliver(push: Push, p: Payload, copy: Boolean, keyId: String?) {
        val from = deviceName(push.sender)?.let { "from $it" }
        val nid = Notifications.idFor(push.id)
        when (p.type) {
            "note" -> {
                val body = p.body.orEmpty()
                if (copy) copyToClipboard(p.title ?: "selfpush", body)
                notify(nid, p.title ?: "Note", body, from, copy, Notifications.shareText(app, nid, body))
            }
            "link" -> {
                val url = p.url.orEmpty()
                if (copy) copyToClipboard(p.title ?: "selfpush link", url)
                notify(nid, p.title ?: "Link", listOfNotNull(p.body, url).joinToString("\n"), from, copy, Notifications.openUrl(app, nid, url))
            }
            "file" -> {
                val fileId = push.file_id
                val meta = p.file
                if (fileId != null && meta != null) DownloadWorker.enqueue(app, push.id, fileId, meta, keyId)
            }
            else -> notify(nid, p.title ?: "Push", p.body ?: "Unsupported push type \"${p.type}\"", from, false, Notifications.openApp(app))
        }
    }

    private fun notify(id: Int, title: String, text: String, from: String?, copied: Boolean, tap: android.app.PendingIntent) {
        val sub = listOfNotNull(from, if (copied) "copied" else null).joinToString(" · ").ifEmpty { null }
        Notifications.show(app, id, Notifications.builder(app, Notifications.CH_PUSH)
            .setContentTitle(title)
            .setContentText(text)
            .setSubText(sub)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(tap)
            .setAutoCancel(true)
            .build())
    }

    /**
     * Writing the clipboard is allowed from the background on every Android version (only
     * *reading* is restricted since Android 10). ClipboardManager wants a Looper thread, so post
     * to main. On Android 13+ the system shows its own "copied" confirmation.
     */
    private suspend fun copyToClipboard(label: String, text: String) = withContext(Dispatchers.Main) {
        try {
            val cm = app.getSystemService(ClipboardManager::class.java)
            cm.setPrimaryClip(ClipData.newPlainText(label, text))
        } catch (e: Exception) {
            android.util.Log.w("selfpush", "clipboard write failed", e)
        }
    }
}
