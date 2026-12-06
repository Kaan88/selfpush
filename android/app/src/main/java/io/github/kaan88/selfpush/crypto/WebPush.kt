package io.github.kaan88.selfpush.crypto

import java.math.BigInteger
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPrivateKeySpec
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Receiving side of Web Push message encryption (RFC 8291, aes128gcm content coding of RFC 8188).
 * The relay encrypts `{"pushId":"..."}` to our P-256 key and auth secret; Play services hands us the body.
 */
object WebPush {
    private fun p256(): ECParameterSpec {
        val g = KeyPairGenerator.getInstance("EC")
        g.initialize(ECGenParameterSpec("secp256r1"))
        return (g.generateKeyPair().public as ECPublicKey).params
    }

    fun generateKeyPair(): KeyPair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()

    /** 65-byte uncompressed point (0x04 || X || Y). */
    fun rawPublic(pub: ECPublicKey): ByteArray {
        fun fixed(b: BigInteger): ByteArray {
            val a = b.toByteArray()
            return when {
                a.size == 32 -> a
                a.size > 32 -> a.copyOfRange(a.size - 32, a.size)
                else -> ByteArray(32 - a.size) + a
            }
        }
        return byteArrayOf(4) + fixed(pub.w.affineX) + fixed(pub.w.affineY)
    }

    fun publicFromRaw(raw: ByteArray): ECPublicKey {
        require(raw.size == 65 && raw[0] == 4.toByte()) { "not an uncompressed P-256 point" }
        val pt = ECPoint(BigInteger(1, raw.copyOfRange(1, 33)), BigInteger(1, raw.copyOfRange(33, 65)))
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(pt, p256())) as ECPublicKey
    }

    fun privateFromScalar(d: ByteArray): PrivateKey =
        KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger(1, d), p256()))

    fun privateFromPkcs8(b: ByteArray): PrivateKey = KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(b))

    private fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)

    /** HKDF-SHA256 with output ≤ 32 bytes (one block). */
    private fun hkdf(salt: ByteArray, ikm: ByteArray, info: ByteArray, len: Int): ByteArray =
        hmac(hmac(salt, ikm), info + byteArrayOf(1)).copyOf(len)

    /**
     * Decrypts an aes128gcm body for (uaPrivate, uaPublic, authSecret). Single record, as Web Push uses.
     * Throws on anything malformed or not for these keys.
     */
    fun decrypt(body: ByteArray, uaPrivate: PrivateKey, uaPublicRaw: ByteArray, authSecret: ByteArray): ByteArray {
        require(body.size >= 21 + 65 + 17) { "body too short" }
        val salt = body.copyOfRange(0, 16)
        val rs = ByteBuffer.wrap(body, 16, 4).int
        val idLen = body[20].toInt() and 0xff
        require(idLen == 65 && rs >= 18) { "bad header" }
        val asPublicRaw = body.copyOfRange(21, 21 + idLen)
        val ct = body.copyOfRange(21 + idLen, body.size)
        require(ct.size <= rs) { "multiple records are not supported" }

        val ka = KeyAgreement.getInstance("ECDH")
        ka.init(uaPrivate)
        ka.doPhase(publicFromRaw(asPublicRaw), true)
        val ecdh = ka.generateSecret()

        val ikm = hkdf(authSecret, ecdh, "WebPush: info\u0000".toByteArray() + uaPublicRaw + asPublicRaw, 32)
        val cek = hkdf(salt, ikm, "Content-Encoding: aes128gcm\u0000".toByteArray(), 16)
        val nonce = hkdf(salt, ikm, "Content-Encoding: nonce\u0000".toByteArray(), 12)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(cek, "AES"), GCMParameterSpec(128, nonce))
        val padded = c.doFinal(ct)
        // Strip padding: trailing zeros, then the delimiter (2 = last record).
        var end = padded.size - 1
        while (end >= 0 && padded[end] == 0.toByte()) end--
        require(end >= 0 && padded[end] == 2.toByte()) { "bad padding delimiter" }
        return padded.copyOf(end)
    }
}
