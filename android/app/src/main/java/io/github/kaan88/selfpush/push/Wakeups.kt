package io.github.kaan88.selfpush.push

import android.content.Context
import android.util.Log
import io.github.kaan88.selfpush.App
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.unifiedpush.android.connector.UnifiedPush

/**
 * How the phone is woken for a new push, in order:
 * 1. push through Google (Play services, no Firebase library) — [GooglePush];
 * 2. only if that fails: UnifiedPush, when a distributor is installed;
 * 3. the opt-in direct connection (foreground service), which the user can also force.
 */
object Wakeups {
    const val INSTANCE = "default"
    private val lock = Mutex()

    fun distributors(ctx: Context): List<String> = UnifiedPush.getDistributors(ctx)

    /** Call after sign-in, on app start and on boot. */
    fun start(ctx: Context, force: Boolean = false) {
        val app = ctx.applicationContext as App
        app.scope.launch { lock.withLock { choose(ctx, force) } }
    }

    private suspend fun choose(ctx: Context, force: Boolean) {
        val app = ctx.applicationContext as App
        val store = app.store
        if (store.token == null) return
        if (store.directConnection) {
            store.wakeMode = "direct"
            DirectService.start(ctx)
            return
        }
        DirectService.stop(ctx)
        val g = try { GooglePush.ensure(ctx, force) } catch (e: Exception) { GooglePush.Outcome.Failed(e.message ?: "error", false) }
        if (g is GooglePush.Outcome.Ok) {
            if (store.wakeMode == "unifiedpush") runCatching { UnifiedPush.unregister(ctx, INSTANCE) }
            store.wakeMode = "google"
            store.wakeProblem = null
            return
        }
        g as GooglePush.Outcome.Failed
        Log.i("selfpush", "push through Google unavailable: ${g.why}")
        store.wakeProblem = g.why
        if (distributors(ctx).isNotEmpty()) {
            if (UnifiedPush.getAckDistributor(ctx) != null) {
                UnifiedPush.register(ctx, INSTANCE)
            } else {
                UnifiedPush.tryUseCurrentOrDefaultDistributor(ctx) { ok -> if (ok) UnifiedPush.register(ctx, INSTANCE) }
            }
        } else {
            store.wakeMode = "none"
        }
    }

    fun setDirect(ctx: Context, on: Boolean) {
        val app = ctx.applicationContext as App
        app.store.directConnection = on
        if (!on) DirectService.stop(ctx)
        start(ctx)
    }

    /** Sign-out: stop everything (best effort). */
    suspend fun stopAll(ctx: Context) {
        val store = (ctx.applicationContext as App).store
        DirectService.stop(ctx)
        runCatching { UnifiedPush.unregister(ctx, INSTANCE) }
        GooglePush.forget(ctx)
        store.upEndpoint = null
        store.wakeMode = "none"
    }

    fun catchUpAsync(ctx: Context) {
        val app = ctx.applicationContext as App
        app.scope.launch { runCatching { app.handler.catchUp() } }
    }
}
