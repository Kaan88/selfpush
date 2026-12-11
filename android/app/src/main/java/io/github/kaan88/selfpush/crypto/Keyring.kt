package io.github.kaan88.selfpush.crypto

/**
 * The current key and the old keys kept for reading (docs/key-rotation.md), as plain lists so they can be
 * unit tested. Lists are newest first.
 */
object Keyring {
    /** The key in [ring] whose key id is [keyId], or null when it isn't kept (any more). */
    fun find(ring: List<ByteArray>, keyId: String): ByteArray? = ring.firstOrNull { KeyRotation.keyId(it) == keyId }

    class Opened(val key: ByteArray, val payload: Payload) {
        val keyId: String get() = KeyRotation.keyId(key)
    }

    /** Tries [ring] in order on [envelope]; null if no key opens it (or it isn't a payload this app understands). */
    fun open(ring: List<ByteArray>, envelope: String): Opened? {
        for (k in ring) {
            try {
                return Opened(k, openPayload(k, envelope))
            } catch (e: Exception) {
                // WrongKeyException, or malformed JSON from a newer client: try the next key
            }
        }
        return null
    }

    /**
     * [oldKeys] with [key] added for reading only. It goes right after the key this device just left (the first
     * old key, which a concurrent roll is compared with), ahead of older keys; the oldest drop off past [max].
     * A key already kept stays where it is.
     */
    fun withReadKey(oldKeys: List<ByteArray>, key: ByteArray, max: Int): List<ByteArray> {
        val out = when {
            oldKeys.any { it.contentEquals(key) } -> oldKeys
            oldKeys.isEmpty() -> listOf(key)
            else -> listOf(oldKeys[0], key) + oldKeys.drop(1)
        }
        return out.take(max)
    }
}
