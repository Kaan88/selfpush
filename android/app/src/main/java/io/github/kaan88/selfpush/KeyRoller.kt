package io.github.kaan88.selfpush

import android.util.Log
import io.github.kaan88.selfpush.crypto.KeyRotation
import io.github.kaan88.selfpush.crypto.Keyring
import io.github.kaan88.selfpush.crypto.WebPush
import io.github.kaan88.selfpush.crypto.b64urlDecode
import io.github.kaan88.selfpush.crypto.b64urlEncode
import io.github.kaan88.selfpush.crypto.generateKeyBytes
import io.github.kaan88.selfpush.crypto.randomBytes
import io.github.kaan88.selfpush.net.Device
import io.github.kaan88.selfpush.net.DeviceKey
import io.github.kaan88.selfpush.net.NewRotation
import io.github.kaan88.selfpush.push.Notifications
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.security.interfaces.ECPublicKey

/**
 * Key rotation (docs/key-rotation.md): publishes this phone's device key, opens new keys other devices send,
 * and rolls a new key to the remaining devices after one is revoked.
 */
object KeyRoller {
    /** Old keys kept to read pushes and files from before a rotation (they expire with the relay's retention). */
    const val OLD_KEYS_MAX = 5
    private val lock = Mutex()

    /** Creates the device key if needed and publishes it, MACed under the current shared key. */
    suspend fun publish() = lock.withLock { publishLocked() }

    private suspend fun publishLocked() {
        val app = App.instance
        val s = app.store
        val key = s.key ?: return
        val id = s.deviceId ?: return
        if (s.token == null) return
        if (s.deviceKeyPrivate == null || s.deviceKeyPublic == null) {
            val pair = WebPush.generateKeyPair()
            s.deviceKeyPrivate = pair.private.encoded
            s.deviceKeyPublic = WebPush.rawPublic(pair.public as ECPublicKey)
            s.deviceKeyPublished = null
        }
        val pub = s.deviceKeyPublic!!
        val kid = KeyRotation.keyId(key)
        if (s.deviceKeyPublished == "$id:$kid") return
        app.api.setDeviceKey(DeviceKey(b64urlEncode(pub), kid, KeyRotation.deviceKeyMac(key, id, pub)))
        s.deviceKeyPublished = "$id:$kid"
    }

    /** Devices whose device key is MACed under our current key can get a new key; the rest must pair again. */
    fun split(devices: List<Device>): Pair<List<Device>, List<Device>> {
        val s = App.instance.store
        val key = s.key ?: return emptyList<Device>() to emptyList()
        val kid = KeyRotation.keyId(key)
        return devices.filter { it.id != s.deviceId }.partition { d ->
            d.keyPub != null && d.keyMac != null && d.keyId == kid &&
                runCatching { KeyRotation.verifyDeviceKeyMac(key, d.id, b64urlDecode(d.keyPub), d.keyMac) }.getOrDefault(false)
        }
    }

    data class Rolled(val sent: List<Device>, val missing: List<Device>)

    /** Seals a new key for every device that can take one, uploads the boxes, then switches this phone over. */
    suspend fun roll(): Rolled = lock.withLock {
        val app = App.instance
        val old = app.store.key ?: throw IllegalStateException("No key to replace")
        val (ready, missing) = split(app.api.devices())
        val newKey = generateKeyBytes()
        val rid = b64urlEncode(randomBytes(16))
        if (ready.isNotEmpty()) {
            val boxes = ready.map { d ->
                val b = KeyRotation.seal(old, newKey, rid, d.id, b64urlDecode(d.keyPub!!))
                io.github.kaan88.selfpush.net.KeyBox(b.device, b.epub, b.box, b.mac)
            }
            app.api.postRotation(NewRotation(rid, KeyRotation.keyId(old), KeyRotation.keyId(newKey), boxes))
        }
        adopt(newKey)
        Rolled(ready, missing)
    }

    private suspend fun adopt(newKey: ByteArray) {
        val s = App.instance.store
        s.oldKeys = s.keyring.take(OLD_KEYS_MAX)
        s.key = newKey
        s.setWrongKey(false)
        publishLocked()
    }

    /** Opens new keys waiting for this phone. Returns true when it got a key (as its current key or for reading). */
    suspend fun receive(): Boolean = lock.withLock {
        val app = App.instance
        val s = app.store
        val id = s.deviceId ?: return@withLock false
        if (s.key == null || s.token == null) return@withLock false
        val priv = s.deviceKeyPrivate?.let { WebPush.privateFromPkcs8(it) } ?: return@withLock false
        var changed = false
        var added = false
        for (w in app.api.waitingKeys()) {
            try {
                val ring = s.keyring
                val old = ring.firstOrNull { KeyRotation.keyId(it) == w.oldKeyId }
                val known = ring.any { KeyRotation.keyId(it) == w.newKeyId }
                if (old != null && !known) {
                    val raw = KeyRotation.open(old, priv, w.rid, id, w.newKeyId, w.epub, w.box, w.mac)
                    val current = s.key!!
                    // If two devices rolled the same key at once, everyone moves to the new key with the lower id.
                    val previous = s.oldKeys.firstOrNull()
                    if (old.contentEquals(current) || (previous != null && old.contentEquals(previous) && w.newKeyId < KeyRotation.keyId(current))) {
                        adopt(raw)
                        changed = true
                    } else {
                        // Kept for reading only: after the key just left (compared with above), ahead of older keys.
                        s.oldKeys = Keyring.withReadKey(s.oldKeys, raw, OLD_KEYS_MAX)
                    }
                    added = true
                }
            } catch (e: Exception) {
                Log.w("selfpush", "key box ${w.rid}", e)
            }
            runCatching { app.api.deleteWaitingKey(w.rid) }
        }
        if (changed) {
            Notifications.show(app, Notifications.ID_KEY_ROLLED, Notifications.builder(app, Notifications.CH_ALERT)
                .setContentTitle("New encryption key")
                .setContentText("Another device removed a device and rolled a new key. This phone now uses it.")
                .setContentIntent(Notifications.openApp(app)).setAutoCancel(true).build())
        }
        added
    }

    /**
     * Publishes the device key and opens waiting keys; failures are logged (catch-up runs again later).
     * Returns true when a key was added, so pushes that couldn't be opened before can be tried again.
     */
    suspend fun sync(): Boolean {
        return try {
            publish()
            receive()
        } catch (e: io.github.kaan88.selfpush.net.UnauthorizedException) {
            throw e
        } catch (e: Exception) {
            Log.w("selfpush", "key sync", e)
            false
        }
    }
}
