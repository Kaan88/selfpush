package io.github.kaan88.selfpush.push

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.crypto.json
import io.github.kaan88.selfpush.net.UnauthorizedException
import io.github.kaan88.selfpush.work.FetchWorker
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.concurrent.thread

/** Play services' answer to a registration request by broadcast (exported, guarded by c2dm SEND). */
class PushRegistrationReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != GoogleRegistration.ACTION_REGISTRATION) return
        if (!GoogleRegistration.senderTrusted(context, this)) return
        GoogleRegistration.onReply(intent, context.packageName, "by broadcast")
    }
}

/**
 * The relay's Web Push, handed over by Play services as `rawData` (aes128gcm). Ordered broadcast with a
 * 10 s budget: the fetch gets 8 s on a thread under goAsync(), then WorkManager takes over.
 */
class PushMessageReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != GoogleRegistration.ACTION_RECEIVE) return
        val app = context.applicationContext as App
        if (!GoogleRegistration.senderTrusted(context, this)) {
            Log.w(TAG, "push message from an untrusted sender: catching up instead")
            FetchWorker.enqueue(app, null)
            return
        }
        if (isOrderedBroadcast) resultCode = Activity.RESULT_OK
        val body = intent.getByteArrayExtra(GoogleRegistration.EXTRA_RAW_DATA)
        val subtype = intent.getStringExtra(GoogleRegistration.EXTRA_SUBTYPE)
        if (body == null || (subtype != null && app.store.gSubtype != null && subtype != app.store.gSubtype)) {
            // "deleted_messages" or an empty body: something may have been missed.
            FetchWorker.enqueue(app, null)
            return
        }
        val pending = goAsync()
        thread(name = "selfpush-push") {
            var id: String? = null
            try {
                val plain = GooglePush.decrypt(app, body) ?: return@thread
                id = json.parseToJsonElement(plain.toString(Charsets.UTF_8)).jsonObject["pushId"]?.jsonPrimitive?.content
                    ?: return@thread
                runBlocking { withTimeout(8_000) { app.handler.fetchAndHandle(id) } }
            } catch (e: UnauthorizedException) {
                // credentials cleared
            } catch (e: Exception) {
                Log.w(TAG, "handling push failed, retrying in WorkManager", e)
                FetchWorker.enqueue(app, id)
            } finally {
                pending.finish()
            }
        }
    }

    private companion object { const val TAG = "selfpush-gms" }
}
