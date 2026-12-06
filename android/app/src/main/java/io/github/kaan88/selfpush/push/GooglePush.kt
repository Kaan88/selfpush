package io.github.kaan88.selfpush.push

import android.content.Context
import android.util.Log
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.BuildConfig
import io.github.kaan88.selfpush.crypto.WebPush
import io.github.kaan88.selfpush.crypto.b64urlDecode
import io.github.kaan88.selfpush.crypto.b64urlEncode
import io.github.kaan88.selfpush.crypto.randomBytes
import io.github.kaan88.selfpush.net.UpSub
import java.security.interfaces.ECPublicKey
import java.util.UUID

/**
 * Push through Google without Firebase: Play services is asked for a token with the relay's VAPID key
 * as sender, the endpoint is `https://fcm.googleapis.com/fcm/send/<token>`, and our own P-256 key and auth
 * secret go to the relay. The relay's Web Push then arrives as a `c2dm.intent.RECEIVE` broadcast
 * ([PushMessageReceiver]) which we decrypt ourselves.
 */
object GooglePush {
    private const val TAG = "selfpush-gms"
    const val KID = "selfpush"
    private const val RENEW_MS = 30L * 24 * 3600 * 1000

    sealed interface Outcome {
        data object Ok : Outcome
        data class Failed(val why: String, val noPlayServices: Boolean) : Outcome
    }

    fun endpoint(token: String) = "https://fcm.googleapis.com/fcm/send/$token"

    /** Registers (again) when needed and makes sure the relay has the subscription. */
    suspend fun ensure(ctx: Context, force: Boolean = false): Outcome {
        val app = ctx.applicationContext as App
        val store = app.store
        val server = store.server ?: return Outcome.Failed("not signed in", false)
        val vapid = runCatching { app.api.config(server).vapidPublicKey }.getOrNull()?.also { store.vapidKey = it } ?: store.vapidKey
            ?: return Outcome.Failed("the relay has no VAPID key (update the relay)", false)
        // Play services wants base64url without padding.
        val sender = b64urlEncode(b64urlDecode(vapid))

        if (store.wpPrivate == null || store.wpPublic == null || store.wpAuth == null) {
            val kp = WebPush.generateKeyPair()
            store.wpPrivate = kp.private.encoded
            store.wpPublic = WebPush.rawPublic(kp.public as ECPublicKey)
            store.wpAuth = randomBytes(16)
            store.gToken = null
        }
        val subtype = store.gSubtype ?: "wp:${ctx.packageName}#${UUID.randomUUID()}".also { store.gSubtype = it }

        val stale = store.gToken == null || store.gSender != sender || store.gAppVersion != BuildConfig.VERSION_CODE ||
            System.currentTimeMillis() - store.gTokenAt > RENEW_MS
        if (force || stale) {
            when (val r = GoogleRegistration.request(ctx, KID, sender, subtype, delete = false, timeoutMs = 30_000)) {
                is RegistrationResult.Token -> {
                    store.gToken = r.token
                    store.gTokenAt = System.currentTimeMillis()
                    store.gAppVersion = BuildConfig.VERSION_CODE
                    store.gSender = sender
                }
                is RegistrationResult.Refused -> return Outcome.Failed("Play services refused: ${r.error}", false)
                is RegistrationResult.NoPlayServices -> return Outcome.Failed(r.detail, r.absent)
            }
        }
        val ep = endpoint(store.gToken!!)
        // Re-send daily too: the relay forgets a subscription whose endpoint answered 404/410.
        if (force || store.gSentEndpoint != ep || System.currentTimeMillis() - store.gSentAt > 24 * 3600 * 1000L) {
            app.api.setWebPush(UpSub(ep, b64urlEncode(store.wpPublic!!), b64urlEncode(store.wpAuth!!)))
            store.gSentEndpoint = ep
            store.gSentAt = System.currentTimeMillis()
        }
        return Outcome.Ok
    }

    /** Body of a RECEIVE broadcast → plaintext, or null when it is not for our keys. */
    fun decrypt(ctx: Context, body: ByteArray): ByteArray? {
        val store = (ctx.applicationContext as App).store
        val priv = store.wpPrivate ?: return null
        val pub = store.wpPublic ?: return null
        val auth = store.wpAuth ?: return null
        return try {
            WebPush.decrypt(body, WebPush.privateFromPkcs8(priv), pub, auth)
        } catch (e: Exception) {
            Log.w(TAG, "undecryptable push message (${e.javaClass.simpleName})")
            null
        }
    }

    /** Sign-out: tell Play services to drop the token (best effort) and forget the keys. */
    suspend fun forget(ctx: Context) {
        val store = (ctx.applicationContext as App).store
        val sender = store.gSender
        val subtype = store.gSubtype
        if (sender != null && subtype != null && store.gToken != null) {
            runCatching { GoogleRegistration.request(ctx, KID, sender, subtype, delete = true, timeoutMs = 10_000) }
        }
        store.clearGoogle()
        store.wpPrivate = null
        store.wpPublic = null
        store.wpAuth = null
    }
}
