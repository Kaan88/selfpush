package io.github.kaan88.selfpush.push

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import io.github.kaan88.selfpush.R
import io.github.kaan88.selfpush.ui.MainActivity

object Notifications {
    const val CH_PUSH = "pushes"
    const val CH_TRANSFER = "transfers"
    const val CH_DIRECT = "direct"
    const val CH_ALERT = "alerts"
    const val CH_PAIR = "pairing"
    const val ID_DIRECT = 1
    const val ID_WRONG_KEY = 2
    const val ID_SIGNED_OUT = 3
    const val ID_PAIR = 4
    const val ID_KEY_ROLLED = 5

    fun createChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(listOf(
            NotificationChannel(CH_PUSH, "Pushes", NotificationManager.IMPORTANCE_HIGH),
            NotificationChannel(CH_TRANSFER, "File transfers", NotificationManager.IMPORTANCE_LOW),
            NotificationChannel(CH_DIRECT, "Direct connection", NotificationManager.IMPORTANCE_MIN).apply {
                description = "Permanent notification while the direct connection is on"
            },
            NotificationChannel(CH_ALERT, "Problems", NotificationManager.IMPORTANCE_DEFAULT),
            NotificationChannel(CH_PAIR, "Pairing requests", NotificationManager.IMPORTANCE_DEFAULT),
        ))
    }

    fun idFor(pushId: String) = 1000 + (pushId.hashCode() and 0x3fffffff)

    private fun flags() = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    fun openApp(ctx: Context): PendingIntent =
        PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags())

    /** Only web pages open from a link push; anything else (javascript:, file:, intent:, …) opens the app instead. */
    fun isWebUrl(url: String?): Boolean = Uri.parse(url.orEmpty()).scheme?.lowercase() in setOf("http", "https")

    fun openUrl(ctx: Context, reqCode: Int, url: String): PendingIntent =
        if (!isWebUrl(url)) openApp(ctx)
        else PendingIntent.getActivity(ctx, reqCode, Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags())

    fun shareText(ctx: Context, reqCode: Int, text: String): PendingIntent {
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
        return PendingIntent.getActivity(ctx, reqCode, Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags())
    }

    fun openFile(ctx: Context, reqCode: Int, uri: Uri, mime: String): PendingIntent {
        val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        return PendingIntent.getActivity(ctx, reqCode, Intent.createChooser(view, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), flags())
    }

    fun builder(ctx: Context, channel: String): NotificationCompat.Builder =
        NotificationCompat.Builder(ctx, channel).setSmallIcon(R.drawable.ic_notification)

    @Suppress("MissingPermission")
    fun show(ctx: Context, id: Int, n: Notification) {
        val nm = NotificationManagerCompat.from(ctx)
        if (nm.areNotificationsEnabled()) {
            try { nm.notify(id, n) } catch (_: SecurityException) { }
        }
    }

    fun cancel(ctx: Context, id: Int) = NotificationManagerCompat.from(ctx).cancel(id)
}
