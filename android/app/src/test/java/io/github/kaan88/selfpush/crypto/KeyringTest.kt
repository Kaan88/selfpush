package io.github.kaan88.selfpush.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Test

class KeyringTest {
    private fun key(n: Int) = ByteArray(32) { n.toByte() }
    private fun ids(l: List<ByteArray>) = l.map { it[0].toInt() }

    @Test fun readKeyGoesAfterTheKeyJustLeft() {
        // Rolled K1 -> K0 here while another device rolled K1 -> K9: K9 is kept for reading, K1 stays first.
        assertEquals(listOf(1, 9, 2, 3), ids(Keyring.withReadKey(listOf(key(1), key(2), key(3)), key(9), 5)))
    }

    @Test fun readKeyEvictsTheOldestWhenFull() {
        val full = listOf(key(1), key(2), key(3), key(4), key(5))
        assertEquals(listOf(1, 9, 2, 3, 4), ids(Keyring.withReadKey(full, key(9), 5)))
    }

    @Test fun readKeyIntoEmptyOrDuplicate() {
        assertEquals(listOf(9), ids(Keyring.withReadKey(emptyList(), key(9), 5)))
        assertEquals(listOf(1, 9, 2), ids(Keyring.withReadKey(listOf(key(1), key(9), key(2)), key(9), 5)))
        assertEquals(listOf(9, 1), ids(Keyring.withReadKey(listOf(key(9), key(1)), key(9), 5)))
    }

    @Test fun findsKeyById() {
        val ring = listOf(key(1), key(2), key(3))
        assertArrayEquals(key(2), Keyring.find(ring, KeyRotation.keyId(key(2))))
        assertNull(Keyring.find(ring, KeyRotation.keyId(key(7))))
    }

    @Test fun opensWithTheRightKeyAndNamesIt() {
        val ring = listOf(key(1), key(2), key(3))
        val env = sealPayload(key(2), Payload(type = "note", body = "hi"))
        val o = Keyring.open(ring, env)!!
        assertSame(ring[1], o.key)
        assertEquals(KeyRotation.keyId(key(2)), o.keyId)
        assertEquals("hi", o.payload.body)
        // The current key's id is recorded too, so a later rotation doesn't lose track of it.
        assertEquals(KeyRotation.keyId(key(1)), Keyring.open(ring, sealPayload(key(1), Payload(type = "note", body = "x")))!!.keyId)
        assertNull(Keyring.open(ring, sealPayload(key(8), Payload(type = "note", body = "x"))))
        assertNull(Keyring.open(ring, "not base64!"))
    }
}
