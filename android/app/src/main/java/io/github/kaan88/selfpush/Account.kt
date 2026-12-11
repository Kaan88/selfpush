package io.github.kaan88.selfpush

import android.content.Context
import android.os.Build
import androidx.browser.customtabs.CustomTabsIntent
import io.github.kaan88.selfpush.auth.Oidc
import io.github.kaan88.selfpush.auth.PendingAuth
import io.github.kaan88.selfpush.crypto.KeyRotation
import io.github.kaan88.selfpush.crypto.Payload
import io.github.kaan88.selfpush.crypto.json
import io.github.kaan88.selfpush.crypto.sealPayload
import io.github.kaan88.selfpush.data.HistoryItem
import io.github.kaan88.selfpush.net.NewPush
import io.github.kaan88.selfpush.net.normalizeServer
import io.github.kaan88.selfpush.push.Wakeups

class NeedClientIdException(val issuer: String) :
    Exception("$issuer does not support dynamic client registration. Enter a client ID (redirect URI io.github.kaan88.selfpush:/oauth).")

/** Sign-in, sign-out and sending; used by the UI. */
object Account {
    /** Steps 1–4 of protocol §1: config, discovery, client ID, then opens the login page. */
    suspend fun startLogin(ctx: Context, serverInput: String) {
        val app = App.instance
        val server = normalizeServer(serverInput)
        val cfg = app.api.config(server)
        val d = Oidc.discover(cfg.issuer)
        val clientId = app.store.manualClientId
            ?: app.store.clientIdFor(cfg.issuer)
            ?: d.registration_endpoint?.let { ep -> Oidc.register(ep).also { app.store.setClientIdFor(cfg.issuer, it) } }
            ?: throw NeedClientIdException(cfg.issuer)
        val p = PendingAuth(server, cfg.issuer, clientId, d.token_endpoint, Oidc.newState(), Oidc.newVerifier())
        app.store.pendingAuth = json.encodeToString(PendingAuth.serializer(), p)
        CustomTabsIntent.Builder().build().launchUrl(ctx, Oidc.authorizeUrl(d, p))
    }

    /** Step 4–5: called with the io.github.kaan88.selfpush:/oauth redirect. */
    suspend fun finishLogin(code: String?, state: String?, error: String?) {
        val app = App.instance
        val p = app.store.pendingAuth?.let { json.decodeFromString(PendingAuth.serializer(), it) }
            ?: throw IllegalStateException("No login in progress")
        if (error != null) throw IllegalStateException("Login failed: $error")
        if (state != p.state || code == null) throw IllegalStateException("Login response did not match (state)")
        val access = try {
            Oidc.exchange(p, code)
        } catch (e: Exception) {
            // A cached dynamic client may have been deleted on the provider: forget it so the next try re-registers.
            app.store.setClientIdFor(p.issuer, null)
            throw e
        }
        val reg = app.api.registerDevice(p.server, access, deviceName())
        app.store.pendingAuth = null
        app.store.server = p.server
        app.store.issuer = p.issuer
        app.store.deviceId = reg.id
        app.store.lastSeen = System.currentTimeMillis()
        app.store.token = reg.token
    }

    fun deviceName(): String {
        val m = Build.MODEL.orEmpty()
        val maker = Build.MANUFACTURER.orEmpty().replaceFirstChar { it.uppercase() }
        return (if (m.startsWith(maker, ignoreCase = true)) m else "$maker $m").trim().ifEmpty { "Android" }
    }

    suspend fun signOut(ctx: Context) {
        val app = App.instance
        Wakeups.stopAll(ctx)
        runCatching { app.api.revoke("me") }
        app.store.clearDevice()
        app.history.clear()
    }

    /** A bare http(s) URL becomes a link push, anything else a note. */
    fun payloadFor(text: String, title: String? = null): Payload {
        val t = text.trim()
        val isUrl = Regex("""^https?://\S+$""", RegexOption.IGNORE_CASE).matches(t)
        return if (isUrl) Payload(type = "link", title = title, url = t) else Payload(type = "note", title = title, body = text)
    }

    suspend fun send(payload: Payload, target: String?) {
        val app = App.instance
        val key = app.store.key ?: throw IllegalStateException("No encryption key")
        val push = app.api.createPush(NewPush(target, sealPayload(key, payload)))
        app.history.add(HistoryItem(push.id, push.created, push.sender, true, payload, keyId = KeyRotation.keyId(key)))
    }
}
