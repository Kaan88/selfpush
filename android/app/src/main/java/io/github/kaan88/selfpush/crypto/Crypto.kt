package io.github.kaan88.selfpush.crypto

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Port of spec/crypto.ts. Spec: docs/protocol.md §4. Pure JVM so the vectors run as unit tests. */

const val CHUNK_SIZE = 8 * 1024 * 1024
const val TAG_LEN = 16

@Serializable
data class FileMeta(
    val name: String,
    val mime: String,
    val size: Long,
    val chunkSize: Int,
    val noncePrefix: String,
    /** Images only: base64 JPEG preview, ≤ 320 px on its longest side and [THUMB_MAX] bytes. */
    val thumb: String? = null,
    /** Files sent as a folder: relative path with "/" (name is its last part). */
    val path: String? = null,
    /** Files sent together: one push per file, all with the same group. */
    val group: FileGroup? = null,
)

@Serializable
data class FileGroup(val id: String, val index: Int, val count: Int)

const val THUMB_MAX = 24 * 1024
const val THUMB_SIDE = 320

/** Field order matches the JS objects, so re-encryption is byte-identical to the vectors. */
@Serializable
data class Payload(
    val v: Int = 1,
    val type: String,
    val title: String? = null,
    val body: String? = null,
    val url: String? = null,
    val file: FileMeta? = null,
)

val json = Json {
    ignoreUnknownKeys = true
    explicitNulls = false
    encodeDefaults = true
}

private val rng = SecureRandom()

fun randomBytes(n: Int): ByteArray = ByteArray(n).also { rng.nextBytes(it) }
fun generateKeyBytes(): ByteArray = randomBytes(32)

fun b64encode(b: ByteArray): String = Base64.getEncoder().encodeToString(b)
fun b64decode(s: String): ByteArray = Base64.getDecoder().decode(s)
fun b64urlEncode(b: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(b)
fun b64urlDecode(s: String): ByteArray = Base64.getUrlDecoder().decode(s.trimEnd('='))

class WrongKeyException(cause: Throwable) : Exception("cannot decrypt (wrong key?)", cause)

private fun aes(key: ByteArray): SecretKeySpec {
    require(key.size == 32) { "key must be 32 bytes" }
    return SecretKeySpec(key, "AES")
}

internal fun gcm(mode: Int, key: ByteArray, iv: ByteArray, aad: ByteArray?): Cipher =
    Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(mode, aes(key), GCMParameterSpec(TAG_LEN * 8, iv))
        if (aad != null) updateAAD(aad)
    }

/** envelope = base64(iv[12] || AES-256-GCM(key, iv, utf8(JSON(payload)))), no AAD. */
fun sealPayload(key: ByteArray, payload: Payload, iv: ByteArray = randomBytes(12)): String =
    sealPlain(key, json.encodeToString(Payload.serializer(), payload).toByteArray(Charsets.UTF_8), iv)

fun sealPlain(key: ByteArray, plain: ByteArray, iv: ByteArray = randomBytes(12)): String {
    require(iv.size == 12)
    return b64encode(iv + gcm(Cipher.ENCRYPT_MODE, key, iv, null).doFinal(plain))
}

fun openPlain(key: ByteArray, envelope: String): ByteArray {
    val raw = b64decode(envelope)
    if (raw.size < 12 + TAG_LEN) throw WrongKeyException(IllegalArgumentException("envelope too short"))
    return try {
        gcm(Cipher.DECRYPT_MODE, key, raw.copyOfRange(0, 12), null).doFinal(raw, 12, raw.size - 12)
    } catch (e: javax.crypto.AEADBadTagException) {
        throw WrongKeyException(e)
    }
}

fun openPayload(key: ByteArray, envelope: String): Payload =
    json.decodeFromString(Payload.serializer(), openPlain(key, envelope).toString(Charsets.UTF_8))

fun chunkIv(noncePrefix: ByteArray, index: Int): ByteArray {
    require(noncePrefix.size == 8)
    return ByteBuffer.allocate(12).put(noncePrefix).putInt(index).array()
}

fun chunkCount(size: Long, chunkSize: Int = CHUNK_SIZE): Int =
    maxOf(1L, (size + chunkSize - 1) / chunkSize).toInt()

/** Total ciphertext bytes: S + 16 * ceil(S / C), at least one (possibly empty) chunk. */
fun cipherSize(size: Long, chunkSize: Int = CHUNK_SIZE): Long = size + TAG_LEN.toLong() * chunkCount(size, chunkSize)

private fun lastAad(isLast: Boolean) = byteArrayOf(if (isLast) 1 else 0)

/** Chunk i (0-based): iv = noncePrefix || uint32be(i), aad = [isLast ? 1 : 0]. Output = ct || tag. */
fun sealChunk(key: ByteArray, noncePrefix: ByteArray, index: Int, isLast: Boolean, plain: ByteArray, len: Int = plain.size): ByteArray =
    gcm(Cipher.ENCRYPT_MODE, key, chunkIv(noncePrefix, index), lastAad(isLast)).doFinal(plain, 0, len)

fun openChunk(key: ByteArray, noncePrefix: ByteArray, index: Int, isLast: Boolean, cipher: ByteArray, len: Int = cipher.size): ByteArray =
    try {
        gcm(Cipher.DECRYPT_MODE, key, chunkIv(noncePrefix, index), lastAad(isLast)).doFinal(cipher, 0, len)
    } catch (e: javax.crypto.AEADBadTagException) {
        throw WrongKeyException(e)
    }

// ---- Pairing QR ----

data class Pairing(val server: String, val key: ByteArray)

private fun encodeURIComponent(s: String): String =
    URLEncoder.encode(s, "UTF-8").replace("+", "%20").replace("%21", "!").replace("%27", "'")
        .replace("%28", "(").replace("%29", ")").replace("%7E", "~")

/** selfpush://pair?server=<url-encoded relay URL>&key=<base64url key, no padding> */
fun pairingUri(server: String, key: ByteArray): String =
    "selfpush://pair?server=${encodeURIComponent(server)}&key=${b64urlEncode(key)}"

fun parsePairingUri(uri: String): Pairing {
    val u = try { URI(uri.trim()) } catch (e: Exception) { throw IllegalArgumentException("not a selfpush pairing code") }
    if (u.scheme != "selfpush" || u.host != "pair") throw IllegalArgumentException("not a selfpush pairing code")
    val params = (u.rawQuery ?: "").split('&').filter { it.isNotEmpty() }.associate {
        val i = it.indexOf('=')
        if (i < 0) it to "" else it.substring(0, i) to URLDecoder.decode(it.substring(i + 1), "UTF-8")
    }
    val server = params["server"]
    val key = try { b64urlDecode(params["key"] ?: "") } catch (e: IllegalArgumentException) { ByteArray(0) }
    if (server.isNullOrEmpty() || key.size != 32) throw IllegalArgumentException("invalid pairing code")
    return Pairing(server, key)
}
