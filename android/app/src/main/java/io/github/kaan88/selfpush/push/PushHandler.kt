package io.github.kaan88.selfpush.push

import android.content.ClipData
import android.content.ClipboardManager
import androidx.core.app.NotificationCompat
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.KeyRoller
import io.github.kaan88.selfpush.crypto.Keyring
import io.github.kaan88.selfpush.crypto.Payload
import io.github.kaan88.selfpush.data.HistoryItem
import io.github.kaan88.selfpush.net.Device
import io.github.kaan88.selfpush.net.Push
import io.github.kaan88.selfpush.work.DownloadWorker
import kotlinx.coroutines.CancellationException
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
        // New keys first, so pushes sent after a key rotation decrypt. A push that came in before its key gets another try.
        if (KeyRoller.sync()) retryUndecrypted()
        // Without a key there is nothing to do with pushes. Leave lastSeen alone, so the pushes sent
        // before pairing are fetched (and decrypted) once the key is there, instead of being skipped.
        if (app.store.key == null) return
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
        val ring = store.keyring
        // Without a key, leave lastSeen alone, so a push that arrives before pairing is fetched again once the
        // key is there. With one, advance it even for pushes already in history: catch-up pages by lastSeen.
        if (ring.isEmpty()) return@withLock
        if (push.created > store.lastSeen) store.lastSeen = push.created
        if (app.history.contains(push.id)) return@withLock
        val outgoing = push.sender == store.deviceId
        // Current key first, then keys from before a rotation; remember which one opened it (its file needs the same).
        val opened = Keyring.open(ring, push.envelope)
        if (opened == null) {
            // Kept with its envelope: it opens later if this phone gets its key after it (see retryUndecrypted).
            app.history.add(HistoryItem(push.id, push.created, push.sender, outgoing, null, envelope = push.envelope, fileId = push.file_id))
            if (!outgoing) {
                store.setWrongKey(true)
                Notifications.show(app, Notifications.ID_WRONG_KEY,
                    Notifications.builder(app, Notifications.CH_ALERT)
                        .setContentTitle("Can't decrypt a push")
                        .setContentText("Wrong key – re-pair this phone with a pairing code.")
                        .setContentIntent(Notifications.openApp(app)).setAutoCancel(true).build())
            }
            return@withLock
        }
        store.setWrongKey(false)
        app.history.add(HistoryItem(push.id, push.created, push.sender, outgoing, opened.payload, keyId = opened.keyId))
        if (!outgoing) deliver(push, opened.payload, copy, opened.keyId)
    }

    /**
     * Tries the pushes in history that no key opened again, after this phone got a key (a push can arrive before
     * the new key it was sealed with). Opened ones are notified and their files fetched, but nothing is copied.
     */
    suspend fun retryUndecrypted() {
        val failed = app.history.items.value.filter { it.payload == null }
        if (failed.isEmpty()) return
        // Items saved by older versions have no envelope: fetch it (outside the lock, it's network).
        val pushes = failed.mapNotNull { h ->
            if (h.envelope != null) Push(h.id, h.created, h.sender, envelope = h.envelope, file_id = h.fileId)
            else try { app.api.push(h.id) } catch (e: CancellationException) { throw e } catch (e: Exception) { null }
        }
        mutex.withLock {
            val ring = app.store.keyring
            var opened = 0
            for (push in pushes) {
                val o = Keyring.open(ring, push.envelope) ?: continue
                val h = app.history.items.value.firstOrNull { it.id == push.id && it.payload == null } ?: continue // deleted meanwhile
                app.history.update(h.id) { it.copy(payload = o.payload, keyId = o.keyId, envelope = null, fileId = null) }
                opened++
                if (!h.outgoing) deliver(push, o.payload, copy = false, o.keyId)
            }
            if (opened > 0) {
                app.store.setWrongKey(false)
                if (app.history.items.value.none { it.payload == null && !it.outgoing }) Notifications.cancel(app, Notifications.ID_WRONG_KEY)
            }
        }
    }

    private suspend fun deliver(push: Push, p: Payload, copy: Boolean, keyId: String) {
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
