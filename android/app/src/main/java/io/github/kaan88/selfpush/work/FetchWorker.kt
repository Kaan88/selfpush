package io.github.kaan88.selfpush.work

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.net.HttpException
import io.github.kaan88.selfpush.net.UnauthorizedException

/** Retries fetching a push after a wake-up whose first fetch failed (e.g. no network yet); id null = catch up. */
class FetchWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as App
        val id = inputData.getString("id")
        return try {
            when {
                inputData.getBoolean("pair", false) -> app.pairingRequests.refresh(notify = true)
                id != null -> app.handler.fetchAndHandle(id)
                else -> app.handler.catchUp()
            }
            Result.success()
        } catch (e: UnauthorizedException) {
            Result.failure()
        } catch (e: HttpException) {
            if (e.code == 404) Result.success() else if (runAttemptCount < 5) Result.retry() else Result.failure()
        } catch (e: Exception) {
            if (runAttemptCount < 5) Result.retry() else Result.failure()
        }
    }

    companion object {
        fun enqueue(ctx: Context, id: String?) =
            enqueue(ctx, "fetch-${id ?: "catchup"}", workDataOf("id" to id))

        fun enqueuePair(ctx: Context) = enqueue(ctx, "fetch-pair", workDataOf("pair" to true))

        private fun enqueue(ctx: Context, name: String, data: Data) {
            val req = OneTimeWorkRequestBuilder<FetchWorker>()
                .setInputData(data)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(ctx).enqueueUniqueWork(name, ExistingWorkPolicy.KEEP, req)
        }
    }
}
