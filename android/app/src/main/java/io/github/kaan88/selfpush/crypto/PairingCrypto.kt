package io.github.kaan88.selfpush.crypto

import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.PrivateKey
import javax.crypto.Cipher
import javax.crypto.KeyAgreement

/** Approve-to-pair cryptography from docs/pairing.md. */
object PairingCrypto {
    private const val KEY_SIZE = 32
    private const val IV_SIZE = 12

    private fun sha256(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)

    fun commit(newPub: ByteArray): ByteArray = sha256(newPub)

    fun checkCode(newPub: ByteArray, approverPub: ByteArray): String {
        val hash = sha256("selfpush-pair-sas".toByteArray(Charsets.UTF_8) + newPub + approverPub)
        val digits = (ByteBuffer.wrap(hash).int.toUInt() % 1_000_000u).toString().padStart(6, '0')
        return digits.take(3) + " " + digits.drop(3)
    }

    fun deriveKey(own: PrivateKey, peer: ByteArray): ByteArray {
        val agreement = KeyAgreement.getInstance("ECDH")
        agreement.init(own)
        agreement.doPhase(WebPush.publicFromRaw(peer), true)
        val secret = agreement.generateSecret()
        require(secret.size == KEY_SIZE) { "Invalid P-256 shared secret" }
        return hkdfSha256(ByteArray(KEY_SIZE), secret, "selfpush-pair-v1".toByteArray(Charsets.UTF_8), KEY_SIZE)
    }

    fun seal(key: ByteArray, requestId: String, sharedKey: ByteArray, iv: ByteArray = randomBytes(IV_SIZE)): String {
        require(sharedKey.size == KEY_SIZE && iv.size == IV_SIZE)
        val cipher = gcm(Cipher.ENCRYPT_MODE, key, iv, requestId.toByteArray(Charsets.UTF_8))
        return b64urlEncode(iv + cipher.doFinal(sharedKey))
    }

    fun open(key: ByteArray, requestId: String, box: String): ByteArray {
        val raw = b64urlDecode(box)
        require(raw.size == IV_SIZE + KEY_SIZE + TAG_LEN) { "Invalid pairing box" }
        val cipher = gcm(Cipher.DECRYPT_MODE, key, raw.copyOf(IV_SIZE), requestId.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(raw, IV_SIZE, raw.size - IV_SIZE)
    }
}
