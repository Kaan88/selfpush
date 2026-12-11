package io.github.kaan88.selfpush.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.net.PairRequest

@Composable
internal fun PairingBanner(onAccept: (PairRequest) -> Unit) {
    val requests by App.instance.pairingRequests.requests.collectAsState()
    if (requests.isEmpty()) return
    LazyColumn(
        Modifier.fillMaxWidth().heightIn(max = 156.dp).padding(horizontal = 16.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        items(requests, key = { it.id }) { request ->
            Card(shape = MaterialTheme.shapes.large, colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)) {
                Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        "\"${request.name}\" wants to join",
                        Modifier.weight(1f),
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    TextButton({ onAccept(request) }) { Text("Review") }
                }
            }
        }
    }
}

@Composable
internal fun PairingDialog(screen: PairingViewModel.Screen, pairing: PairingViewModel, onPaired: () -> Unit) {
    when (screen) {
        is PairingViewModel.Screen.Joining -> AlertDialog(
            onDismissRequest = pairing::cancel,
            title = { Text("Approve from another device") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("Open selfpush on your phone or another browser and approve this device")
                    screen.code?.let {
                        CheckCode(it)
                        Text("Make sure the other device shows the same check code before approving.")
                    }
                }
            },
            confirmButton = { TextButton(pairing::cancel) { Text("Cancel") } },
        )
        is PairingViewModel.Screen.Approving -> AlertDialog(
            onDismissRequest = { if (!screen.sending) pairing.cancel() },
            title = { Text("Approve ${screen.name}?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    val code = screen.code
                    if (code == null) {
                        Text("Waiting for the new device to show its check code…")
                    } else {
                        CheckCode(code)
                        Text(if (screen.sending) "Approving…" else "Does the new device show $code?")
                    }
                }
            },
            confirmButton = {
                Button(pairing::approve, enabled = screen.code != null && !screen.sending) { Text("Approve") }
            },
            dismissButton = { TextButton(pairing::cancel, enabled = !screen.sending) { Text("Reject") } },
        )
        is PairingViewModel.Screen.Finished -> {
            val close = {
                if (screen.paired) onPaired()
                pairing.cancel()
            }
            AlertDialog(
                onDismissRequest = close,
                text = { Text(screen.message) },
                confirmButton = { TextButton(close) { Text("OK") } },
            )
        }
        PairingViewModel.Screen.Cancelling -> AlertDialog(
            onDismissRequest = {},
            text = { Text("Cancelling pairing…") },
            confirmButton = {},
        )
    }
}

@Composable
private fun CheckCode(code: String) {
    Text(code, style = MaterialTheme.typography.headlineMedium, fontFamily = FontFamily.Monospace)
}
