package io.github.kaan88.selfpush.work

import android.content.Context
import android.util.Log
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.crypto.CHUNK_SIZE
import io.github.kaan88.selfpush.crypto.FileMeta
import io.github.kaan88.selfpush.crypto.Payload
import io.github.kaan88.selfpush.crypto.b64encode
import io.github.kaan88.selfpush.crypto.cipherSize
import io.github.kaan88.selfpush.crypto.encryptFile
import io.github.kaan88.selfpush.crypto.randomBytes
import io.github.kaan88.selfpush.crypto.sealPayload
import io.github.kaan88.selfpush.data.HistoryItem
import io.github.kaan88.selfpush.data.Thumbs
import io.github.kaan88.selfpush.net.NewPush
import io.github.kaan88.selfpush.net.UnauthorizedException
import io.github.kaan88.selfpush.push.Notifications
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Semaphore
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Encrypts and uploads a file (8 MiB chunks, 1-based parts, ≤3 in flight, 3 retries per part),
 * then posts the file push. Input is a private copy in cacheDir, deleted afterwards.
 */
class UploadWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    private val name get() = inputData.getString("name") ?: "file"
    private val nid get() = Notifications.idFor(id.toString())

    override suspend fun getForegroundInfo(): ForegroundInfo = progressInfo(applicationContext, nid, "Sending $name", 0, 1)

    override suspend fun doWork(): Result {
        val app = applicationContext as App
        val file = File(inputData.getString("path") ?: return Result.failure())
        val mime = inputData.getString("mime") ?: "application/octet-stream"
        val target = inputData.getString("target")
        val key = app.store.key ?: return Result.failure()
        if (!file.isFile) return Result.failure()
        try { setForeground(getForegroundInfo()) } catch (e: Exception) { /* not allowed from background: continue */ }

        val size = file.length()
        val prefix = randomBytes(8)
        var fileId: String? = null
        try {
            fileId = app.api.createFile(cipherSize(size))
            val sent = AtomicLong(0)
            val gate = Semaphore(3)
            coroutineScope {
                val jobs = mutableListOf<kotlinx.coroutines.Deferred<Unit>>()
                file.inputStream().buffered().use { input ->
                    encryptFile(input, size, key, prefix) { i, ct ->
                        gate.acquire()
                        jobs += async {
                            try {
                                putWithRetry(app, fileId, i + 1, ct)
                                val done = sent.addAndGet((ct.size - 16).toLong())
                                try { setForeground(progressInfo(applicationContext, nid, "Sending $name", done, size)) } catch (_: Exception) {}
                            } finally {
                                gate.release()
                            }
                        }
                    }
                }
                jobs.awaitAll()
            }
            app.api.completeFile(fileId)
            val payload = Payload(type = "file", title = inputData.getString("title"),
                file = FileMeta(name, mime, size, CHUNK_SIZE, b64encode(prefix), Thumbs.make(file, mime)))
            val push = app.api.createPush(NewPush(target, sealPayload(key, payload), fileId))
            app.history.add(HistoryItem(push.id, push.created, push.sender, true, payload))
            Notifications.cancel(applicationContext, nid)
            file.delete()
            return Result.success()
        } catch (e: UnauthorizedException) {
            file.delete()
            return Result.failure()
        } catch (e: Exception) {
            Log.w("selfpush", "upload failed", e)
            fileId?.let { runCatching { app.api.abortFile(it) } }
            if (runAttemptCount < 2) return Result.retry()
            file.delete()
            Notifications.show(applicationContext, nid, Notifications.builder(applicationContext, Notifications.CH_ALERT)
                .setContentTitle("Couldn't send $name").setContentText(e.message ?: "upload failed").setAutoCancel(true).build())
            return Result.failure()
        }
    }

    private suspend fun putWithRetry(app: App, fileId: String, part: Int, data: ByteArray) {
        var attempt = 0
        while (true) {
            try {
                app.api.putPart(fileId, part, data)
                return
            } catch (e: UnauthorizedException) {
                throw e
            } catch (e: Exception) {
                if (++attempt > 3) throw e
                delay(1000L * attempt)
            }
        }
    }

    companion object {
        /** [path] must be a private copy; it is deleted when done. */
        fun enqueue(ctx: Context, path: String, name: String, mime: String, target: String?, title: String?) {
            val req = OneTimeWorkRequestBuilder<UploadWorker>()
                .setInputData(workDataOf("path" to path, "name" to name, "mime" to mime, "target" to target, "title" to title))
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .addTag("upload")
                .build()
            WorkManager.getInstance(ctx).enqueue(req)
        }

        fun newCacheFile(ctx: Context): File = File(File(ctx.cacheDir, "outgoing").apply { mkdirs() }, UUID.randomUUID().toString())
    }
}
