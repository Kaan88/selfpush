package io.github.kaan88.selfpush.data

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.media.ExifInterface
import android.graphics.Matrix
import android.util.Base64
import io.github.kaan88.selfpush.crypto.THUMB_MAX
import io.github.kaan88.selfpush.crypto.THUMB_SIDE
import java.io.ByteArrayOutputStream
import java.io.File

/** Image previews for file pushes (docs/protocol.md §4: file.thumb). */
object Thumbs {
    /** A small JPEG of an image file as base64, or null when it isn't an image Android can decode. */
    fun make(file: File, mime: String): String? {
        if (!mime.startsWith("image/")) return null
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.path, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= THUMB_SIDE) sample *= 2
            val decoded = BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
            val upright = rotate(decoded, file)
            for ((side, quality) in listOf(THUMB_SIDE to 72, THUMB_SIDE to 50, 240 to 50, 160 to 50)) {
                val bytes = jpeg(upright, side, quality)
                if (bytes.size <= THUMB_MAX) return Base64.encodeToString(bytes, Base64.NO_WRAP)
            }
            null
        } catch (e: Exception) {
            null
        } catch (e: OutOfMemoryError) {
            null
        }
    }

    private fun rotate(b: Bitmap, file: File): Bitmap {
        val degrees = try {
            when (ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
                ExifInterface.ORIENTATION_ROTATE_90 -> 90f
                ExifInterface.ORIENTATION_ROTATE_180 -> 180f
                ExifInterface.ORIENTATION_ROTATE_270 -> 270f
                else -> 0f
            }
        } catch (e: Exception) { 0f }
        if (degrees == 0f) return b
        return Bitmap.createBitmap(b, 0, 0, b.width, b.height, Matrix().apply { postRotate(degrees) }, true)
    }

    private fun jpeg(src: Bitmap, side: Int, quality: Int): ByteArray {
        val scale = minOf(1f, side.toFloat() / maxOf(src.width, src.height))
        val w = maxOf(1, Math.round(src.width * scale))
        val h = maxOf(1, Math.round(src.height * scale))
        // JPEG has no transparency: draw on white.
        val out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        Canvas(out).apply { drawColor(Color.WHITE); drawBitmap(Bitmap.createScaledBitmap(src, w, h, true), 0f, 0f, null) }
        return ByteArrayOutputStream().also { out.compress(Bitmap.CompressFormat.JPEG, quality, it) }.toByteArray()
    }

    /** Decodes a received preview, after checking it is a small JPEG. */
    fun decode(thumb: String?): Bitmap? {
        if (thumb == null || thumb.length > (THUMB_MAX + 2) / 3 * 4) return null
        return try {
            val bytes = Base64.decode(thumb, Base64.DEFAULT)
            if (bytes.size < 3 || bytes[0] != 0xFF.toByte() || bytes[1] != 0xD8.toByte()) return null
            // A few KB of JPEG can describe an enormous image; read its size first and decode a preview,
            // so a crafted push can't take the app down with a huge bitmap.
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= THUMB_SIDE) sample *= 2
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
        } catch (e: Exception) {
            null
        } catch (e: OutOfMemoryError) {
            null
        }
    }
}
