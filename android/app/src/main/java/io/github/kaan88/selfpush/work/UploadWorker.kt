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
import io.github.kaan88.selfpush.crypto.FileGroup
import io.github.kaan88.selfpush.crypto.FileMeta
import io.github.kaan88.selfpush.crypto.KeyRotation
import io.github.kaan88.selfpush.crypto.Payload
import io.github.kaan88.selfpush.crypto.b64decode
import io.github.kaan88.selfpush.crypto.b64encode
import io.github.kaan88.selfpush.crypto.json
import io.github.kaan88.selfpush.crypto.cipherSize
import io.github.kaan88.selfpush.crypto.encryptFile
import io.github.kaan88.selfpush.crypto.randomBytes
import io.github.kaan88.selfpush.crypto.sealPayload
import io.github.kaan88.selfpush.data.HistoryItem
import io.github.kaan88.selfpush.data.Thumbs
import io.github.kaan88.selfpush.net.HttpException
import io.github.kaan88.selfpush.net.NewPush
import io.github.kaan88.selfpush.net.UnauthorizedException
import io.github.kaan88.selfpush.push.Notifications
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Semaphore
import kotlinx.serialization.Serializable
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/**
 * Encrypts and uploads a file (8 MiB chunks, 1-based parts, ≤3 in flight, 3 retries per part),
 * then posts the file push. Input is a private copy in cacheDir, deleted afterwards.
 *
 * If an attempt fails, the relay keeps the parts it got: the upload's id and nonce prefix are kept
 * beside the copy, and the next attempt asks the relay which parts it has and sends only the rest.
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
        val stateFile = File(file.path + ".state")
        var fileId: String? = null
        try {
            // Carry on from an earlier attempt when the relay still has it (and the key hasn't changed).
            val kid = KeyRotation.keyId(key)
            var have = emptySet<Int>()
            var prefix: ByteArray? = null
            var completed = false
            readState(stateFile)?.takeIf { it.keyId == kid }?.let { st ->
                try {
                    val parts = app.api.fileParts(st.fileId)
                    if (parts.size == cipherSize(size)) {
                        fileId = st.fileId; prefix = b64decode(st.noncePrefix); have = parts.parts.toSet()
                        completed = parts.completed
                    }
                } catch (e: HttpException) {
                    if (e.code != 404) throw e
                }
            }
            val noncePrefix = prefix ?: randomBytes(8)
            val id = fileId ?: app.api.createFile(cipherSize(size)).also {
                fileId = it
                stateFile.writeText(json.encodeToString(UploadState.serializer(), UploadState(it, b64encode(noncePrefix), kid)))
            }
            val sent = AtomicLong(0)
            val gate = Semaphore(3)
            if (!completed) coroutineScope {
                val jobs = mutableListOf<kotlinx.coroutines.Deferred<Unit>>()
                file.inputStream().buffered().use { input ->
                    encryptFile(input, size, key, noncePrefix) { i, ct ->
                        if (i + 1 in have) { sent.addAndGet((ct.size - 16).toLong()); return@encryptFile }
                        gate.acquire()
                        jobs += async {
                            try {
                                putWithRetry(app, id, i + 1, ct)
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
            if (!completed) app.api.completeFile(id)
            val group = inputData.getString("groupId")?.let {
                FileGroup(it, inputData.getInt("groupIndex", 0), inputData.getInt("groupCount", 1))
            }
            val payload = Payload(type = "file", title = inputData.getString("title"),
                file = FileMeta(name, mime, size, CHUNK_SIZE, b64encode(noncePrefix), Thumbs.make(file, mime),
                    inputData.getString("relPath"), group))
            val push = app.api.createPush(NewPush(target, sealPayload(key, payload), id))
            app.history.add(HistoryItem(push.id, push.created, push.sender, true, payload, keyId = kid))
            Notifications.cancel(applicationContext, nid)
            file.delete(); stateFile.delete()
            return Result.success()
        } catch (e: UnauthorizedException) {
            file.delete(); stateFile.delete()
            return Result.failure()
        } catch (e: Exception) {
            Log.w("selfpush", "upload failed", e)
            // Keep what the relay has; the next attempt resumes. WorkManager waits for a network between attempts.
            if (runAttemptCount < MAX_ATTEMPTS) return Result.retry()
            fileId?.let { runCatching { app.api.abortFile(it) } }
            file.delete(); stateFile.delete()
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

    @Serializable private data class UploadState(val fileId: String, val noncePrefix: String, val keyId: String)

    private fun readState(f: File): UploadState? =
        if (!f.isFile) null else runCatching { json.decodeFromString(UploadState.serializer(), f.readText()) }.getOrNull()

    companion object {
        /** Attempts before giving up on an upload (with WorkManager's growing back-off in between). */
        const val MAX_ATTEMPTS = 6

        /**
         * [path] must be a private copy; it is deleted when done. [relPath] is the file's place in a sent folder;
         * [group] (id, index, count) ties files sent together.
         */
        fun enqueue(ctx: Context, path: String, name: String, mime: String, target: String?, title: String?,
                    relPath: String? = null, group: FileGroup? = null) {
            val req = OneTimeWorkRequestBuilder<UploadWorker>()
                .setInputData(workDataOf("path" to path, "name" to name, "mime" to mime, "target" to target, "title" to title,
                    "relPath" to relPath, "groupId" to group?.id, "groupIndex" to (group?.index ?: 0), "groupCount" to (group?.count ?: 1)))
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .addTag("upload")
                .build()
            WorkManager.getInstance(ctx).enqueue(req)
        }

        fun newCacheFile(ctx: Context): File = File(File(ctx.cacheDir, "outgoing").apply { mkdirs() }, UUID.randomUUID().toString())
    }
}
