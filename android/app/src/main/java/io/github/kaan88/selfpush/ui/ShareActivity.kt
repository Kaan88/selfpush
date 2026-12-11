package io.github.kaan88.selfpush.ui

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.core.content.IntentCompat
import io.github.kaan88.selfpush.Account
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.net.Device
import kotlinx.coroutines.launch

/** Share target (ACTION_SEND / SEND_MULTIPLE): text, links and files. */
class ShareActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val app = App.instance
        if (app.store.token == null || app.store.key == null) {
            Toast.makeText(this, "Sign in to selfpush first", Toast.LENGTH_LONG).show()
            startActivity(Intent(this, MainActivity::class.java))
            finish()
            return
        }
        val streams: List<Uri> = when (intent.action) {
            Intent.ACTION_SEND_MULTIPLE -> IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
        }
        val sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString().orEmpty()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)

        setContent {
            SelfpushTheme {
                var devices by remember { mutableStateOf<List<Device>>(emptyList()) }
                var target by remember { mutableStateOf<String?>(null) }
                var text by remember { mutableStateOf(sharedText) }
                var busy by remember { mutableStateOf(false) }
                var error by remember { mutableStateOf<String?>(null) }
                val scope = rememberCoroutineScope()
                LaunchedEffect(Unit) { runCatching { devices = loadDevices() } }
                AlertDialog(
                    onDismissRequest = { finish() },
                    title = { Text(when (streams.size) { 0 -> "Send with selfpush"; 1 -> "Send 1 file"; else -> "Send ${streams.size} files" }) },
                    text = {
                        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            if (streams.isEmpty()) {
                                OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth().heightIn(max = 240.dp), label = { Text("Text or link") })
                            } else {
                                Text(streams.joinToString("\n") { it.lastPathSegment ?: it.toString() }, maxLines = 4)
                            }
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text("To", Modifier.padding(end = 8.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                                TargetPicker(devices, target, { target = it })
                            }
                            error?.let { Text(it) }
                            if (busy) Row { CircularProgressIndicator(Modifier.padding(4.dp)) }
                        }
                    },
                    confirmButton = {
                        Button(enabled = !busy && (streams.isNotEmpty() || text.isNotBlank()), onClick = {
                            busy = true
                            scope.launch {
                                try {
                                    if (streams.isEmpty()) {
                                        Account.send(Account.payloadFor(text, subject), target)
                                        Toast.makeText(applicationContext, "Sent", Toast.LENGTH_SHORT).show()
                                    } else {
                                        val n = queueFileUploads(applicationContext, streams.map { Outgoing(it) }, target)
                                        Toast.makeText(applicationContext, sendingText(n, streams.size), Toast.LENGTH_SHORT).show()
                                    }
                                    finish()
                                } catch (e: Exception) {
                                    error = e.message ?: e.toString()
                                    busy = false
                                }
                            }
                        }) { Text("Send") }
                    },
                    dismissButton = { TextButton(onClick = { finish() }) { Text("Cancel") } },
                )
            }
        }
    }
}
