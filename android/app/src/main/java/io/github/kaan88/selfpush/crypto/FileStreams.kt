package io.github.kaan88.selfpush.crypto

import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/** Reads up to [len] bytes, stopping only at EOF. */
fun InputStream.readFully(buf: ByteArray, len: Int): Int {
    var got = 0
    while (got < len) {
        val r = read(buf, got, len - got)
        if (r < 0) break
        got += r
    }
    return got
}

/** Streams ciphertext [input] into plaintext [out], splitting at chunkSize + 16 (protocol §4). */
suspend fun decryptFile(input: InputStream, out: OutputStream, key: ByteArray, m: FileMeta, progress: suspend (Long) -> Unit = {}) {
    val prefix = b64decode(m.noncePrefix)
    val count = chunkCount(m.size, m.chunkSize)
    val buf = ByteArray(m.chunkSize + TAG_LEN)
    var done = 0L
    for (i in 0 until count) {
        val last = i == count - 1
        val want = if (last) (m.size - m.chunkSize.toLong() * i).toInt() + TAG_LEN else buf.size
        val got = input.readFully(buf, want)
        if (got < want) throw IOException("truncated download (chunk $i)")
        val pt = openChunk(key, prefix, i, last, buf, got)
        out.write(pt)
        done += pt.size
        progress(done)
    }
}

/**
 * Reads [size] plaintext bytes from [input] and calls [onChunk] with (index, ciphertext) for each
 * chunk, in order. [onChunk] may suspend to bound the number of chunks in flight.
 */
suspend fun encryptFile(input: InputStream, size: Long, key: ByteArray, noncePrefix: ByteArray, chunkSize: Int = CHUNK_SIZE,
                        onChunk: suspend (Int, ByteArray) -> Unit) {
    val count = chunkCount(size, chunkSize)
    for (i in 0 until count) {
        val last = i == count - 1
        val want = if (last) (size - chunkSize.toLong() * i).toInt() else chunkSize
        val buf = ByteArray(want)
        if (input.readFully(buf, want) < want) throw IOException("file shrank while reading")
        onChunk(i, sealChunk(key, noncePrefix, i, last, buf))
    }
}
