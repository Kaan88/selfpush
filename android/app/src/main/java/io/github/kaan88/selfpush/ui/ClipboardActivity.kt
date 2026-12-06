package io.github.kaan88.selfpush.ui

import android.app.PendingIntent
import android.content.ClipboardManager
import android.content.Intent
import android.os.Build
import android.service.quicksettings.TileService
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.lifecycle.lifecycleScope
import io.github.kaan88.selfpush.Account
import io.github.kaan88.selfpush.App
import kotlinx.coroutines.launch

/**
 * Transparent activity started by the "Send clipboard" tile. Android 10+ only lets the focused app
 * read the clipboard, so this waits for window focus, reads it, sends it to all devices and closes.
 */
class ClipboardActivity : ComponentActivity() {
    private var done = false

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (!hasFocus || done) return
        done = true
        val app = App.instance
        val text = getSystemService(ClipboardManager::class.java).primaryClip
            ?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
        when {
            app.store.token == null || app.store.key == null -> { toast("Sign in to selfpush first"); finish() }
            text.isNullOrEmpty() -> { toast("Clipboard is empty"); finish() }
            else -> lifecycleScope.launch {
                try {
                    Account.send(Account.payloadFor(text), null)
                    toast("Clipboard sent")
                } catch (e: Exception) {
                    toast("Couldn't send: ${e.message}")
                }
                finish()
            }
        }
    }

    private fun toast(s: String) = Toast.makeText(applicationContext, s, Toast.LENGTH_SHORT).show()
}

class ClipboardTileService : TileService() {
    override fun onClick() {
        super.onClick()
        val i = Intent(this, ClipboardActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= 34) {
            startActivityAndCollapse(PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE))
        } else {
            @Suppress("DEPRECATION", "StartActivityAndCollapseDeprecated")
            startActivityAndCollapse(i)
        }
    }
}
