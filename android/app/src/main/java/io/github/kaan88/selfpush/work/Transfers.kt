package io.github.kaan88.selfpush.work

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.work.ForegroundInfo
import io.github.kaan88.selfpush.push.Notifications

internal fun progressInfo(ctx: Context, id: Int, title: String, done: Long, total: Long): ForegroundInfo {
    val pct = if (total > 0) (done * 100 / total).toInt() else 0
    val n = Notifications.builder(ctx, Notifications.CH_TRANSFER)
        .setContentTitle(title)
        .setProgress(100, pct, total <= 0)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .build()
    return if (Build.VERSION.SDK_INT >= 29) ForegroundInfo(id, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else ForegroundInfo(id, n)
}
