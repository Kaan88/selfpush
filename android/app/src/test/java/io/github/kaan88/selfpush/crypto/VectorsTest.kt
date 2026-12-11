package io.github.kaan88.selfpush.crypto

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.boolean
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.File

/** Runs spec/vectors.json (shared with every client). */
class VectorsTest {
    private val v: JsonObject = Json.parseToJsonElement(locate().readText()).jsonObject
    private val key = hex(v.str("keyHex"))

    private fun locate(): File {
        var dir: File? = File("").absoluteFile
        while (dir != null) {
            val f = File(dir, "spec/vectors.json")
            if (f.isFile) return f
            dir = dir.parentFile
        }
        error("spec/vectors.json not found above ${File("").absolutePath}")
    }

    private fun JsonObject.str(k: String) = this[k]!!.jsonPrimitive.content
    private fun hex(s: String) = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

    @Test fun approvePairingCommitAndCheckCode() {
        val p = v.getValue("approvePairing").jsonObject
        val newPub = b64urlDecode(p.str("newPub"))
        val approverPub = b64urlDecode(p.str("approverPub"))
        assertEquals(p.str("commit"), b64urlEncode(PairingCrypto.commit(newPub)))
        assertEquals(p.str("checkCode"), PairingCrypto.checkCode(newPub, approverPub))
    }

    @Test fun approvePairingEcdhAndHkdf() {
        val p = v.getValue("approvePairing").jsonObject
        val newPrivate = WebPush.privateFromScalar(hex(p.str("newPrivateHex")))
        val approverPrivate = WebPush.privateFromScalar(hex(p.str("approverPrivateHex")))
        val expected = hex(p.str("pairKeyHex"))
        assertArrayEquals(expected, PairingCrypto.deriveKey(newPrivate, b64urlDecode(p.str("approverPub"))))
        assertArrayEquals(expected, PairingCrypto.deriveKey(approverPrivate, b64urlDecode(p.str("newPub"))))
        assertArrayEquals(expected, hkdfSha256(ByteArray(32), hex(p.str("sharedHex")), "selfpush-pair-v1".toByteArray(), 32))
    }

    @Test fun approvePairingBoxAuthenticatesRequestIdAndCiphertext() {
        val p = v.getValue("approvePairing").jsonObject
        val pairKey = hex(p.str("pairKeyHex"))
        val id = p.str("id")
        val box = p.str("box")
        assertEquals(box, PairingCrypto.seal(pairKey, id, key, hex(p.str("ivHex"))))
        assertArrayEquals(key, PairingCrypto.open(pairKey, id, box))
        assertThrows(javax.crypto.AEADBadTagException::class.java) { PairingCrypto.open(pairKey, id + "A", box) }
        val tampered = b64urlDecode(box)
        tampered[12] = (tampered[12].toInt() xor 1).toByte()
        assertThrows(javax.crypto.AEADBadTagException::class.java) {
            PairingCrypto.open(pairKey, id, b64urlEncode(tampered))
        }
    }

    @Test fun envelopes() {
        for (e in v["envelopes"]!!.jsonArray.map { it.jsonObject }) {
            val expected = json.decodeFromJsonElement(Payload.serializer(), e["payload"]!!)
            val opened = openPayload(key, e.str("envelope"))
            assertEquals(expected, opened)
            assertEquals(e.str("envelope"), sealPayload(key, opened, hex(e.str("ivHex"))))
        }
    }

    @Test fun fileChunks() {
        val f = v["file"]!!.jsonObject
        val prefix = hex(f.str("noncePrefixHex"))
        val chunkSize = f["chunkSize"]!!.jsonPrimitive.int
        val plain = b64decode(f.str("plainB64"))
        val chunks = f["chunks"]!!.jsonArray.map { it.jsonObject }
        assertEquals(chunkCount(plain.size.toLong(), chunkSize), chunks.size)
        var total = 0L
        val joined = java.io.ByteArrayOutputStream()
        for (c in chunks) {
            val i = c["index"]!!.jsonPrimitive.int
            val last = c["isLast"]!!.jsonPrimitive.boolean
            val ct = b64decode(c.str("cipherB64"))
            total += ct.size
            val pt = openChunk(key, prefix, i, last, ct)
            assertArrayEquals(b64decode(c.str("plainB64")), pt)
            assertArrayEquals(ct, sealChunk(key, prefix, i, last, pt))
            joined.write(pt)
            // Wrong "last" flag must fail (truncation protection).
            assertThrows(WrongKeyException::class.java) { openChunk(key, prefix, i, !last, ct) }
        }
        assertArrayEquals(plain, joined.toByteArray())
        assertEquals(cipherSize(plain.size.toLong(), chunkSize), total)
        assertEquals(16L, cipherSize(0, chunkSize))
    }

    @Test fun pairing() {
        val p = v["pairing"]!!.jsonObject
        val parsed = parsePairingUri(p.str("uri"))
        assertEquals(p.str("server"), parsed.server)
        assertArrayEquals(key, parsed.key)
        assertEquals(p.str("uri"), pairingUri(p.str("server"), key))
        assertThrows(IllegalArgumentException::class.java) { parsePairingUri("https://example.com") }
        assertThrows(IllegalArgumentException::class.java) { parsePairingUri("selfpush://pair?server=x&key=AAEC") }
    }

    @Test fun keyRotation() {
        val r = v.getValue("keyRotation").jsonObject
        val newKey = hex(r.str("newKeyHex"))
        val devicePub = b64urlDecode(r.str("devicePub"))
        val deviceId = r.str("deviceId")
        assertEquals(r.str("oldKeyId"), KeyRotation.keyId(key))
        assertEquals(r.str("newKeyId"), KeyRotation.keyId(newKey))
        assertArrayEquals(hex(r.str("macKeyHex")), KeyRotation.macKey(key))
        assertEquals(r.str("keyMac"), KeyRotation.deviceKeyMac(key, deviceId, devicePub))
        assertEquals(true, KeyRotation.verifyDeviceKeyMac(key, deviceId, devicePub, r.str("keyMac")))
        assertEquals(false, KeyRotation.verifyDeviceKeyMac(key, "dev-b", devicePub, r.str("keyMac")))

        val eph = java.security.KeyPair(WebPush.publicFromRaw(b64urlDecode(r.str("ephemeralPub"))), WebPush.privateFromScalar(hex(r.str("ephemeralPrivateHex"))))
        val box = KeyRotation.seal(key, newKey, r.str("rid"), deviceId, devicePub, eph, hex(r.str("ivHex")))
        assertEquals(KeyRotation.Box(deviceId, r.str("ephemeralPub"), r.str("box"), r.str("mac")), box)

        val priv = WebPush.privateFromScalar(hex(r.str("devicePrivateHex")))
        assertArrayEquals(newKey, KeyRotation.open(key, priv, r.str("rid"), deviceId, r.str("newKeyId"), box.epub, box.box, box.mac))
        assertThrows(SecurityException::class.java) { KeyRotation.open(newKey, priv, r.str("rid"), deviceId, r.str("newKeyId"), box.epub, box.box, box.mac) }
        assertThrows(SecurityException::class.java) { KeyRotation.open(key, priv, r.str("rid"), "dev-b", r.str("newKeyId"), box.epub, box.box, box.mac) }
    }

    @Test fun keyRotationRoundTrip() {
        val pair = WebPush.generateKeyPair()
        val pub = WebPush.rawPublic(pair.public as java.security.interfaces.ECPublicKey)
        val newKey = generateKeyBytes()
        val b = KeyRotation.seal(key, newKey, "rid", "me", pub)
        assertArrayEquals(newKey, KeyRotation.open(key, pair.private, "rid", "me", KeyRotation.keyId(newKey), b.epub, b.box, b.mac))
    }

    @Test fun wrongKey() {
        val e = v["envelopes"]!!.jsonArray[0].jsonObject.str("envelope")
        assertThrows(WrongKeyException::class.java) { openPayload(ByteArray(32), e) }
    }
}

class StreamsTest {
    @Test fun roundTrip() = kotlinx.coroutines.runBlocking {
        val key = generateKeyBytes()
        val prefix = randomBytes(8)
        for (size in listOf(0, 1, 7, 8, 9, 16, 17, 100)) {
            val plain = randomBytes(size)
            val ct = java.io.ByteArrayOutputStream()
            var n = 0
            encryptFile(plain.inputStream(), size.toLong(), key, prefix, 8) { i, c -> assertEquals(n++, i); ct.write(c) }
            assertEquals(cipherSize(size.toLong(), 8), ct.size().toLong())
            val meta = FileMeta("f", "application/octet-stream", size.toLong(), 8, b64encode(prefix))
            val out = java.io.ByteArrayOutputStream()
            decryptFile(ct.toByteArray().inputStream(), out, key, meta)
            assertArrayEquals(plain, out.toByteArray())
            if (size > 8) {
                // Dropping the last chunk must not decrypt silently.
                val cut = ct.toByteArray().copyOf(8 + 16)
                val meta2 = meta.copy(size = 8)
                assertThrows(WrongKeyException::class.java) {
                    kotlinx.coroutines.runBlocking { decryptFile(cut.inputStream(), java.io.ByteArrayOutputStream(), key, meta2) }
                }
            }
        }
    }
}
