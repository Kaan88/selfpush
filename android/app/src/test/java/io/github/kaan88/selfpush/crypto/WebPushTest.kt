package io.github.kaan88.selfpush.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/** RFC 8291 Appendix A / Section 5. */
class WebPushTest {
    private val uaPublic = b64urlDecode("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
    private val uaPrivate = b64urlDecode("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94")
    private val auth = b64urlDecode("BTBZMqHH6r4Tts7J_aSIgg")
    // 86-octet header || ciphertext, as given separately in Appendix A.
    private val body = b64urlDecode("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8") +
        b64urlDecode("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ")

    @Test fun rfc8291AppendixA() {
        val pt = WebPush.decrypt(body, WebPush.privateFromScalar(uaPrivate), uaPublic, auth)
        assertEquals("When I grow up, I want to be a watermelon", pt.toString(Charsets.UTF_8))
    }

    @Test fun rawPublicRoundTrip() {
        assertArrayEquals(uaPublic, WebPush.rawPublic(WebPush.publicFromRaw(uaPublic)))
        val kp = WebPush.generateKeyPair()
        val raw = WebPush.rawPublic(kp.public as java.security.interfaces.ECPublicKey)
        assertEquals(65, raw.size)
        WebPush.privateFromPkcs8(kp.private.encoded)
    }

    @Test fun wrongAuthFails() {
        assertThrows(Exception::class.java) { WebPush.decrypt(body, WebPush.privateFromScalar(uaPrivate), uaPublic, ByteArray(16)) }
    }
}
