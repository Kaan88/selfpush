package io.github.kaan88.selfpush.crypto

import java.security.KeyPair
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.interfaces.ECPublicKey
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** Port of the key rotation part of spec/crypto.ts. Spec: docs/key-rotation.md. Pure JVM for the vector tests. */
object KeyRotation {
    private val ZERO_SALT = ByteArray(32)

    /** Joins byte strings with a 0x00 separator between them. */
    private fun joined(vararg parts: ByteArray): ByteArray {
        var out = ByteArray(0)
        parts.forEachIndexed { i, p -> out = if (i == 0) p else out + byteArrayOf(0) + p }
        return out
    }

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)

    private fun utf8(s: String) = s.toByteArray(Charsets.UTF_8)

    /** keyId = base64url(first 8 bytes of SHA-256("selfpush-key-id" || key)). */
    fun keyId(key: ByteArray): String =
        b64urlEncode(MessageDigest.getInstance("SHA-256").digest(utf8("selfpush-key-id") + key).copyOf(8))

    fun macKey(key: ByteArray): ByteArray = hkdfSha256(ZERO_SALT, key, utf8("selfpush-mac-v1"), 32)

    fun deviceKeyMac(key: ByteArray, deviceId: String, pub: ByteArray): String =
        b64urlEncode(hmac(macKey(key), joined(utf8("selfpush-device-key-v1"), utf8(deviceId), pub)))

    fun verifyDeviceKeyMac(key: ByteArray, deviceId: String, pub: ByteArray, mac: String): Boolean =
        try { MessageDigest.isEqual(b64urlDecode(deviceKeyMac(key, deviceId, pub)), b64urlDecode(mac)) } catch (e: IllegalArgumentException) { false }

    data class Box(val device: String, val epub: String, val box: String, val mac: String)

    private fun macInput(rid: String, device: String, newKeyId: String, epub: ByteArray, box: ByteArray) =
        joined(utf8("selfpush-rotate-v1"), utf8(rid), utf8(device), utf8(newKeyId), epub, box)

    private fun wrapKey(priv: PrivateKey, peer: ByteArray): ByteArray {
        val shared = KeyAgreement.getInstance("ECDH").apply {
            init(priv)
            doPhase(WebPush.publicFromRaw(peer), true)
        }.generateSecret()
        return hkdfSha256(ZERO_SALT, shared, utf8("selfpush-rotate-v1"), 32)
    }

    fun seal(
        oldKey: ByteArray, newKey: ByteArray, rid: String, device: String, devicePub: ByteArray,
        ephemeral: KeyPair = WebPush.generateKeyPair(), iv: ByteArray = randomBytes(12),
    ): Box {
        require(newKey.size == 32 && iv.size == 12)
        val epub = WebPush.rawPublic(ephemeral.public as ECPublicKey)
        val ct = gcm(Cipher.ENCRYPT_MODE, wrapKey(ephemeral.private, devicePub), iv, joined(utf8(rid), utf8(device))).doFinal(newKey)
        val box = iv + ct
        val mac = hmac(macKey(oldKey), macInput(rid, device, keyId(newKey), epub, box))
        return Box(device, b64urlEncode(epub), b64urlEncode(box), b64urlEncode(mac))
    }

    /** Checks the MAC with the old key, decrypts with this device's key and checks the new key's id. */
    fun open(oldKey: ByteArray, devicePrivate: PrivateKey, rid: String, device: String, newKeyId: String, epubB64: String, boxB64: String, macB64: String): ByteArray {
        val epub = b64urlDecode(epubB64)
        val box = b64urlDecode(boxB64)
        require(epub.size == 65 && box.size == 60) { "bad rotation box" }
        val want = hmac(macKey(oldKey), macInput(rid, device, newKeyId, epub, box))
        if (!MessageDigest.isEqual(want, b64urlDecode(macB64))) throw SecurityException("rotation box MAC does not match the old key")
        val raw = gcm(Cipher.DECRYPT_MODE, wrapKey(devicePrivate, epub), box.copyOfRange(0, 12), joined(utf8(rid), utf8(device)))
            .doFinal(box, 12, box.size - 12)
        if (keyId(raw) != newKeyId) throw SecurityException("rotation box key does not match its key id")
        return raw
    }
}
