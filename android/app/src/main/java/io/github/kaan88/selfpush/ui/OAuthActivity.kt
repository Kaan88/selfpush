package io.github.kaan88.selfpush.ui

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.lifecycleScope
import io.github.kaan88.selfpush.Account
import io.github.kaan88.selfpush.push.Wakeups
import kotlinx.coroutines.launch

/** Receives the io.github.kaan88.selfpush:/oauth redirect and finishes sign-in. */
class OAuthActivity : ComponentActivity() {
    private var error by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            SelfpushTheme {
                Surface(Modifier.fillMaxSize()) {
                    Column(Modifier.padding(24.dp), verticalArrangement = Arrangement.spacedBy(16.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        val e = error
                        if (e == null) {
                            CircularProgressIndicator()
                            Text("Signing in…")
                        } else {
                            Text(e)
                            Button(onClick = { back() }) { Text("Back") }
                        }
                    }
                }
            }
        }
        if (savedInstanceState == null) handle(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent) {
        val uri = intent.data ?: return back()
        lifecycleScope.launch {
            try {
                Account.finishLogin(uri.getQueryParameter("code"), uri.getQueryParameter("state"),
                    uri.getQueryParameter("error")?.let { it + (uri.getQueryParameter("error_description")?.let { d -> ": $d" } ?: "") })
                Wakeups.start(this@OAuthActivity, force = true)
                back()
            } catch (e: Exception) {
                error = e.message ?: e.toString()
            }
        }
    }

    private fun back() {
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }
}
