package io.github.kaan88.selfpush.work

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import androidx.core.content.FileProvider
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.crypto.FileMeta
import io.github.kaan88.selfpush.crypto.Keyring
import io.github.kaan88.selfpush.crypto.WrongKeyException
import io.github.kaan88.selfpush.crypto.json
import io.github.kaan88.selfpush.crypto.decryptFile
import io.github.kaan88.selfpush.net.HttpException
import io.github.kaan88.selfpush.net.UnauthorizedException
import io.github.kaan88.selfpush.push.Notifications
import java.io.File
import java.io.IOException
import java.io.OutputStream

/**
 * Downloads a file push, decrypting chunk by chunk into Downloads/selfpush/
 * (MediaStore on Android 10+, the app's own Downloads folder on 8–9).
 */
class DownloadWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    private val pushId get() = inputData.getString("pushId")!!
    private val meta get() = json.decodeFromString(FileMeta.serializer(), inputData.getString("meta")!!)
    private val nid get() = Notifications.idFor(pushId)

    override suspend fun getForegroundInfo(): ForegroundInfo = progressInfo(applicationContext, nid, "Receiving ${meta.name}", 0, meta.size)

    override suspend fun doWork(): Result {
        val app = applicationContext as App
        val fileId = inputData.getString("fileId") ?: return Result.failure()
        val m = meta
        // The file is sealed with the key that opened its push, which may have been replaced since.
        // (Work queued by older versions without a key id ran with the current key.)
        val kid = inputData.getString("keyId")
        val key = if (kid == null) app.store.key ?: return Result.failure()
            else Keyring.find(app.store.keyring, kid) ?: run {
                fail(m, "Can't decrypt: this phone no longer has the key it was sent with"); return Result.failure()
            }
        try { setForeground(getForegroundInfo()) } catch (e: Exception) { /* background start not allowed: run anyway */ }

        var target: Target? = null
        try {
            target = Target.create(applicationContext, m.name, m.mime, m.path)
            app.api.downloadFile(fileId).use { res ->
                target.out.use { out -> decryptFile(res.body.byteStream(), out, key, m) { done -> setProgressNotification(m, done) } }
            }
            target.finish()
        } catch (e: UnauthorizedException) {
            target?.discard(); return Result.failure()
        } catch (e: WrongKeyException) {
            target?.discard(); fail(m, "Can't decrypt (wrong key?)"); return Result.failure()
        } catch (e: HttpException) {
            target?.discard()
            if (e.code == 404) { fail(m, "The file has expired or was deleted"); return Result.failure() }
            return retryOrFail(m, e)
        } catch (e: IOException) {
            target?.discard(); return retryOrFail(m, e)
        }

        app.history.update(pushId) { it.copy(localUri = target.uri.toString()) }
        val preview = io.github.kaan88.selfpush.data.Thumbs.decode(m.thumb)
        Notifications.show(applicationContext, nid, Notifications.builder(applicationContext, Notifications.CH_PUSH)
            .setContentTitle(m.name)
            .setContentText("Saved to " + (listOf("Downloads", "selfpush") + io.github.kaan88.selfpush.data.Paths.split(m.path, m.name).first).joinToString("/"))
            .apply {
                // Files sent together are bundled, and only the first makes a sound.
                m.group?.let { g -> setGroup("selfpush-${g.id}"); if (g.index > 0) setSilent(true) }
            }
            .apply {
                if (preview != null) setLargeIcon(preview).setStyle(androidx.core.app.NotificationCompat.BigPictureStyle().bigPicture(preview).bigLargeIcon(null as android.graphics.Bitmap?))
            }
            .setContentIntent(Notifications.openFile(applicationContext, nid, target.uri, m.mime))
            .setAutoCancel(true)
            .build())
        return Result.success()
    }

    private fun retryOrFail(m: FileMeta, e: Exception): Result {
        Log.w("selfpush", "download failed", e)
        if (runAttemptCount < 3) return Result.retry()
        fail(m, "Download failed: ${e.message}")
        return Result.failure()
    }

    private fun fail(m: FileMeta, msg: String) {
        Notifications.show(applicationContext, nid, Notifications.builder(applicationContext, Notifications.CH_ALERT)
            .setContentTitle(m.name).setContentText(msg).setAutoCancel(true).build())
    }

    private var lastPct = -1
    private suspend fun setProgressNotification(m: FileMeta, done: Long) {
        val pct = if (m.size > 0) (done * 100 / m.size).toInt() else 100
        if (pct == lastPct) return
        lastPct = pct
        try { setForeground(progressInfo(applicationContext, nid, "Receiving ${m.name}", done, m.size)) } catch (_: Exception) {}
    }

    /** A place to write the plaintext. */
    private class Target(val uri: Uri, val out: OutputStream, private val ctx: Context, private val file: File?) {
        fun finish() {
            if (file == null && Build.VERSION.SDK_INT >= 29) {
                ctx.contentResolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
            }
        }
        fun discard() {
            runCatching { out.close() }
            if (file != null) file.delete() else runCatching { ctx.contentResolver.delete(uri, null, null) }
        }

        companion object {
            fun create(ctx: Context, name: String, mime: String, path: String? = null): Target {
                val (dirs, safe) = io.github.kaan88.selfpush.data.Paths.split(path, name)
                if (Build.VERSION.SDK_INT >= 29) {
                    val values = ContentValues().apply {
                        put(MediaStore.MediaColumns.DISPLAY_NAME, safe)
                        put(MediaStore.MediaColumns.MIME_TYPE, mime.ifBlank { "application/octet-stream" })
                        put(MediaStore.MediaColumns.RELATIVE_PATH, (listOf(Environment.DIRECTORY_DOWNLOADS, "selfpush") + dirs).joinToString("/"))
                        put(MediaStore.MediaColumns.IS_PENDING, 1)
                    }
                    val uri = ctx.contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: throw IOException("MediaStore insert failed")
                    val out = ctx.contentResolver.openOutputStream(uri) ?: throw IOException("cannot open $uri")
                    return Target(uri, out, ctx, null)
                }
                // Android 8–9: app-specific Downloads/selfpush (no storage permission needed).
                val dir = dirs.fold(File(ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: ctx.filesDir, "selfpush")) { d, s -> File(d, s) }.apply { mkdirs() }
                var f = File(dir, safe)
                var n = 1
                while (f.exists()) f = File(dir, safe.substringBeforeLast('.') + " ($n)" + (if ('.' in safe) "." + safe.substringAfterLast('.') else "")).also { n++ }
                val uri = FileProvider.getUriForFile(ctx, ctx.packageName + ".files", f)
                return Target(uri, f.outputStream(), ctx, f)
            }
        }
    }

    companion object {
        fun enqueue(ctx: Context, pushId: String, fileId: String, meta: FileMeta, keyId: String? = null) {
            val req = OneTimeWorkRequestBuilder<DownloadWorker>()
                .setInputData(workDataOf("pushId" to pushId, "fileId" to fileId, "meta" to json.encodeToString(FileMeta.serializer(), meta), "keyId" to keyId))
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .build()
            WorkManager.getInstance(ctx).enqueueUniqueWork("download-$pushId", ExistingWorkPolicy.KEEP, req)
        }
    }
}
