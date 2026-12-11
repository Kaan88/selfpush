package io.github.kaan88.selfpush.ui

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.format.DateUtils
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.key
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import io.github.kaan88.selfpush.R
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import io.github.kaan88.selfpush.Account
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.KeyRoller
import io.github.kaan88.selfpush.data.Thumbs
import io.github.kaan88.selfpush.NeedClientIdException
import io.github.kaan88.selfpush.crypto.Pairing
import io.github.kaan88.selfpush.crypto.generateKeyBytes
import io.github.kaan88.selfpush.crypto.pairingUri
import io.github.kaan88.selfpush.crypto.parsePairingUri
import io.github.kaan88.selfpush.data.HistoryItem
import io.github.kaan88.selfpush.net.Device
import io.github.kaan88.selfpush.net.normalizeServer
import io.github.kaan88.selfpush.push.Notifications
import io.github.kaan88.selfpush.push.Wakeups
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    /** A selfpush://pair link opened from outside (e.g. the camera app). */
    private var incomingPairing by mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        takePairing(intent)
        setContent { SelfpushTheme { Root(incomingPairing) { incomingPairing = null } } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        takePairing(intent)
    }

    private fun takePairing(i: Intent?) {
        val d = i?.data ?: return
        if (d.scheme == "selfpush" && d.host == "pair") incomingPairing = d.toString()
    }

    override fun onResume() {
        super.onResume()
        if (App.instance.store.token != null) {
            Wakeups.start(this)
            Wakeups.catchUpAsync(this)
            App.instance.pairingRequests.refreshAsync()
        }
    }
}

/** Applies a pairing URI: stores relay and key. Returns the relay URL. */
private fun applyPairing(text: String): String = applyPairing(parsePairingUri(text))

internal fun applyPairing(p: Pairing): String {
    val store = App.instance.store
    store.key = p.key
    store.oldKeys = emptyList()
    store.setWrongKey(false)
    if (store.token == null) store.server = normalizeServer(p.server)
    // Pushes the old key couldn't open may open now, and pushes that arrived before this key
    // (catch-up stops without a key) are still waiting on the relay.
    App.instance.let { app -> app.scope.launch { runCatching { app.handler.retryUndecrypted(); app.handler.catchUp() } } }
    return p.server
}

@Composable
private fun Root(incomingPairing: String?, consumed: () -> Unit) {
    val app = App.instance
    val ctx = LocalContext.current
    val pairing: PairingViewModel = viewModel()
    val pairingScreen by pairing.screen.collectAsState()
    val signedIn by app.store.signedIn.collectAsState()
    var hasKey by remember { mutableStateOf(app.store.key != null) }
    var message by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(incomingPairing) {
        if (incomingPairing != null) {
            pairing.cancel()
            message = try { "Paired with ${applyPairing(incomingPairing)}"; } catch (e: Exception) { e.message }
            hasKey = app.store.key != null
            consumed()
        }
    }
    val notifPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    LaunchedEffect(signedIn) {
        if (!signedIn) pairing.cancel()
        if (signedIn && Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    message?.let { m ->
        AlertDialog(onDismissRequest = { message = null }, confirmButton = { TextButton({ message = null }) { Text("OK") } }, text = { Text(m) })
    }
    pairingScreen?.let { screen ->
        PairingDialog(screen, pairing, onPaired = { hasKey = true })
    }
    when {
        !signedIn -> SetupScreen(onKey = { hasKey = true }, onMessage = { message = it })
        !hasKey -> KeyScreen(onRequestApproval = pairing::join, onDone = { hasKey = true }, onMessage = { message = it })
        else -> MainScreen(pairing, onSignedOut = { hasKey = app.store.key != null })
    }
}

@Composable
private fun rememberScanner(onResult: (String) -> Unit) = rememberLauncherForActivityResult(ScanContract()) { r ->
    r.contents?.let(onResult)
}

private fun scanOptions() = ScanOptions()
    .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
    .setPrompt("Scan the selfpush pairing code")
    .setBeepEnabled(false)
    .setOrientationLocked(false)

/** The app icon: the arrow mark on the red gradient, as on the launcher. */
@Composable
internal fun BrandMark(size: Dp) {
    Box(
        Modifier.size(size).clip(RoundedCornerShape(size * 0.28f))
            .background(Brush.linearGradient(listOf(Color(0xFFE5484D), Color(0xFFB4232A)))),
    ) {
        Image(painterResource(R.drawable.ic_selfpush_foreground), contentDescription = null, modifier = Modifier.fillMaxSize())
    }
}

/** A rounded square with an icon in it, used at the start of list rows. */
@Composable
private fun IconTile(icon: Int, tint: Color = MaterialTheme.colorScheme.primary, bg: Color = MaterialTheme.colorScheme.primaryContainer) {
    Box(Modifier.size(44.dp).clip(MaterialTheme.shapes.small).background(bg), contentAlignment = Alignment.Center) {
        Icon(painterResource(icon), contentDescription = null, tint = tint, modifier = Modifier.size(22.dp))
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary,
        modifier = Modifier.padding(start = 4.dp, top = 12.dp, bottom = 2.dp))
}

@Composable
private fun SoftCard(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Card(
        modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) { Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp), content = content) }
}

@Composable
private fun Hero(title: String, text: String, mark: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(top = 24.dp, bottom = 8.dp), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        mark()
        Text(title, style = MaterialTheme.typography.headlineSmall, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center)
        Text(text, style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
private fun SetupScreen(onKey: () -> Unit, onMessage: (String) -> Unit) {
    val app = App.instance
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var server by remember { mutableStateOf(app.store.server.orEmpty()) }
    var clientId by remember { mutableStateOf(app.store.manualClientId.orEmpty()) }
    var showClientId by remember { mutableStateOf(app.store.manualClientId != null) }
    var busy by remember { mutableStateOf(false) }
    val scanner = rememberScanner { text ->
        try { server = applyPairing(text); onKey() } catch (e: Exception) { onMessage(e.message ?: "invalid code") }
    }

    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Hero("Welcome to selfpush", "Send notes, links and files between your own devices, end-to-end encrypted.") { BrandMark(72.dp) }
        SoftCard {
            Text("Connect to your relay", style = MaterialTheme.typography.titleMedium)
            Text("Enter your relay's address, or scan the pairing code that a device you already set up shows in its settings.",
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            OutlinedTextField(server, { server = it }, Modifier.fillMaxWidth(), label = { Text("Relay URL or pairing code") },
                placeholder = { Text("https://push.example.com") }, singleLine = true, shape = MaterialTheme.shapes.small)
            if (showClientId) {
                OutlinedTextField(clientId, { clientId = it }, Modifier.fillMaxWidth(), singleLine = true, shape = MaterialTheme.shapes.small,
                    label = { Text("OIDC client ID (optional)") },
                    supportingText = { Text("Only if your login provider has no dynamic registration. Redirect URI: io.github.kaan88.selfpush:/oauth") })
            }
            Button(enabled = !busy && server.isNotBlank(), modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp), onClick = {
                busy = true
                scope.launch {
                    try {
                        var s = server.trim()
                        if (s.startsWith("selfpush:")) { s = applyPairing(s); server = s; onKey() }
                        app.store.manualClientId = clientId.trim()
                        Account.startLogin(ctx, s)
                    } catch (e: NeedClientIdException) {
                        showClientId = true
                        onMessage(e.message!!)
                    } catch (e: Exception) {
                        onMessage("Couldn't start sign-in: ${e.message}")
                    } finally {
                        busy = false
                    }
                }
            }) {
                if (busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                else Text("Sign in")
            }
            OutlinedButton(onClick = { scanner.launch(scanOptions()) }, Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                Icon(painterResource(R.drawable.ic_camera), null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Scan pairing code")
            }
        }
        if (!showClientId) TextButton(onClick = { showClientId = true }, Modifier.align(Alignment.CenterHorizontally)) {
            Text("Advanced: enter a client ID")
        }
    }
}

@Composable
private fun KeyScreen(onRequestApproval: () -> Unit, onDone: () -> Unit, onMessage: (String) -> Unit) {
    val app = App.instance
    var paste by remember { mutableStateOf("") }
    var confirmNew by remember { mutableStateOf(false) }
    val scanner = rememberScanner { text ->
        try { applyPairing(text); onDone() } catch (e: Exception) { onMessage(e.message ?: "invalid code") }
    }
    fun usePaste() { try { applyPairing(paste); onDone() } catch (e: Exception) { onMessage(e.message ?: "invalid code") } }

    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Hero("Get your encryption key", "All your devices share one key, so only they can read your pushes. Get it from a device you already set up.") {
            Box(Modifier.size(72.dp).clip(RoundedCornerShape(20.dp)).background(MaterialTheme.colorScheme.primaryContainer), contentAlignment = Alignment.Center) {
                Icon(painterResource(R.drawable.ic_key), null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(36.dp))
            }
        }
        SoftCard {
            Text("Recommended", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.primary)
            Text("Ask a signed-in device to approve this phone. You compare a short code on both screens, and the key is sent encrypted.",
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Button(onClick = onRequestApproval, Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Approve from another device") }
        }
        SoftCard {
            Text("Or use a pairing code", style = MaterialTheme.typography.titleSmall)
            OutlinedButton(onClick = { scanner.launch(scanOptions()) }, Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                Icon(painterResource(R.drawable.ic_camera), null, Modifier.size(18.dp))
                Spacer(Modifier.width(8.dp))
                Text("Scan pairing code")
            }
            OutlinedTextField(paste, { paste = it }, Modifier.fillMaxWidth(), label = { Text("…or paste it") }, singleLine = true,
                shape = MaterialTheme.shapes.small,
                trailingIcon = { TextButton(enabled = paste.isNotBlank(), onClick = ::usePaste) { Text("Use") } })
        }
        TextButton(onClick = { confirmNew = true }, Modifier.align(Alignment.CenterHorizontally)) { Text("This is my first device: create a new key") }
    }
    if (confirmNew) AlertDialog(
        onDismissRequest = { confirmNew = false },
        title = { Text("Create a new key?") },
        text = { Text("Only do this for your first device. Devices with another key can't read your pushes.") },
        confirmButton = { TextButton({ app.store.key = generateKeyBytes(); app.store.oldKeys = emptyList(); confirmNew = false; onDone() }) { Text("Create") } },
        dismissButton = { TextButton({ confirmNew = false }) { Text("Cancel") } },
    )
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MainScreen(pairing: PairingViewModel, onSignedOut: () -> Unit) {
    var tab by remember { mutableIntStateOf(0) }
    var devices by remember { mutableStateOf<List<Device>>(emptyList()) }
    var reload by remember { mutableIntStateOf(0) }
    LaunchedEffect(reload) { runCatching { devices = loadDevices() } }
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (tab == 0) { BrandMark(30.dp); Spacer(Modifier.width(12.dp)) }
                        Text(listOf("selfpush", "Devices", "Settings")[tab], fontWeight = FontWeight.SemiBold)
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
        bottomBar = {
            NavigationBar(containerColor = MaterialTheme.colorScheme.surfaceContainer) {
                NavigationBarItem(tab == 0, { tab = 0 }, { Icon(painterResource(R.drawable.ic_inbox), null) }, label = { Text("Push") })
                NavigationBarItem(tab == 1, { tab = 1; reload++ }, { Icon(painterResource(R.drawable.ic_devices), null) }, label = { Text("Devices") })
                NavigationBarItem(tab == 2, { tab = 2 }, { Icon(Icons.Filled.Settings, null) }, label = { Text("Settings") })
            }
        },
    ) { pad ->
        Column(Modifier.padding(pad).fillMaxSize()) {
            PairingBanner(pairing::accept)
            when (tab) {
                0 -> PushTab(devices)
                1 -> DevicesTab(devices, onChanged = { reload++ }, onSignedOut = onSignedOut)
                else -> SettingsTab(onSignedOut)
            }
        }
    }
}

@Composable
private fun PushTab(devices: List<Device>) {
    val app = App.instance
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val history by app.history.items.collectAsState()
    val wrongKey by app.store.wrongKey.collectAsState()
    var text by remember { mutableStateOf("") }
    var target by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            try {
                val n = queueFileUploads(ctx, uris.map { Outgoing(it) }, target)
                Toast.makeText(ctx, sendingText(n, uris.size), Toast.LENGTH_SHORT).show()
            } catch (e: Exception) { Toast.makeText(ctx, e.message, Toast.LENGTH_LONG).show() }
        }
    }
    val folderPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree ->
        if (tree == null) return@rememberLauncherForActivityResult
        scope.launch {
            try {
                val files = listFolder(ctx, tree)
                if (files.isEmpty()) { Toast.makeText(ctx, "That folder has no files.", Toast.LENGTH_LONG).show(); return@launch }
                val n = queueFileUploads(ctx, files, target)
                val capped = if (files.size >= FOLDER_MAX_FILES) " (the first $FOLDER_MAX_FILES)" else ""
                Toast.makeText(ctx, sendingText(n, files.size) + capped, Toast.LENGTH_SHORT).show()
            } catch (e: Exception) { Toast.makeText(ctx, e.message, Toast.LENGTH_LONG).show() }
        }
    }
    fun send() {
        busy = true
        scope.launch {
            try { Account.send(Account.payloadFor(text), target); text = "" } catch (e: Exception) {
                Toast.makeText(ctx, "Couldn't send: ${e.message}", Toast.LENGTH_LONG).show()
            }
            busy = false
        }
    }
    val sections = remember(history) { historySections(history) }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (wrongKey) item {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer), shape = MaterialTheme.shapes.large) {
                Row(Modifier.padding(16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Icon(Icons.Filled.Warning, null, tint = MaterialTheme.colorScheme.onErrorContainer)
                    Text("A push could not be decrypted: this phone probably has the wrong key. Pair it again in Settings.",
                        color = MaterialTheme.colorScheme.onErrorContainer)
                }
            }
        }
        item {
            Card(
                shape = MaterialTheme.shapes.large,
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            ) {
                TextField(
                    text, { text = it }, Modifier.fillMaxWidth().heightIn(min = 96.dp),
                    placeholder = { Text("Type a note or paste a link") },
                    maxLines = 8,
                    colors = TextFieldDefaults.colors(
                        focusedContainerColor = Color.Transparent, unfocusedContainerColor = Color.Transparent,
                        disabledContainerColor = Color.Transparent,
                        focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
                        disabledIndicatorColor = Color.Transparent,
                    ),
                )
                Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TargetPicker(devices, target, { target = it }, Modifier.weight(1f, fill = false))
                    Spacer(Modifier.weight(1f))
                    if (text.isEmpty()) IconButton(onClick = { pasteClipboard(ctx)?.let { text = it } }) {
                        Icon(painterResource(R.drawable.ic_copy), "Paste")
                    }
                    IconButton(onClick = { picker.launch(arrayOf("*/*")) }) { Icon(painterResource(R.drawable.ic_attach), "Send files") }
                    IconButton(onClick = { folderPicker.launch(null) }) { Icon(painterResource(R.drawable.ic_folder), "Send a folder") }
                    FilledIconButton(onClick = ::send, enabled = !busy && text.isNotBlank()) {
                        if (busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp)
                        else Icon(Icons.AutoMirrored.Filled.Send, "Send")
                    }
                }
            }
        }
        if (history.isEmpty()) item { EmptyHistory() }
        sections.forEach { (title, list) ->
            item(key = "section-$title") { SectionTitle(title) }
            items(list, key = { it.id }) { h -> HistoryRow(h) }
        }
    }
}

/** Splits history (newest first) into Today, Yesterday and Earlier. */
private fun historySections(history: List<HistoryItem>): List<Pair<String, List<HistoryItem>>> {
    val day = 24 * 60 * 60 * 1000L
    val startOfToday = java.util.Calendar.getInstance().apply {
        set(java.util.Calendar.HOUR_OF_DAY, 0); set(java.util.Calendar.MINUTE, 0)
        set(java.util.Calendar.SECOND, 0); set(java.util.Calendar.MILLISECOND, 0)
    }.timeInMillis
    val groups = history.groupBy {
        when {
            it.created >= startOfToday -> "Today"
            it.created >= startOfToday - day -> "Yesterday"
            else -> "Earlier"
        }
    }
    return listOf("Today", "Yesterday", "Earlier").mapNotNull { t -> groups[t]?.let { t to it } }
}

@Composable
private fun EmptyHistory() {
    Column(Modifier.fillMaxWidth().padding(vertical = 40.dp, horizontal = 24.dp), horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        IconTile(R.drawable.ic_inbox)
        Text("Nothing here yet", style = MaterialTheme.typography.titleMedium)
        Text("Pushes you send or receive show up here. You can also share to selfpush from any app.",
            style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

private fun pasteClipboard(ctx: android.content.Context): String? {
    val clip = ctx.getSystemService(ClipboardManager::class.java).primaryClip ?: return null
    if (clip.itemCount == 0) return null
    return clip.getItemAt(0).coerceToText(ctx)?.toString()?.takeIf { it.isNotBlank() }
}

@Composable
private fun HistoryRow(h: HistoryItem) {
    val app = App.instance
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val p = h.payload
    var menu by remember { mutableStateOf(false) }
    val who = if (h.outgoing) "You sent" else (app.handler.deviceName(h.sender) ?: "Another device")
    val whenText = DateUtils.getRelativeTimeSpanString(h.created).toString()
    val file = p?.file

    val copyText: String? = when {
        p == null -> null
        p.type == "note" -> p.body.orEmpty()
        p.type == "link" -> p.url.orEmpty()
        else -> null
    }
    val openIntent: Intent? = when {
        p == null -> null
        p.type == "link" && Notifications.isWebUrl(p.url) -> Intent(Intent.ACTION_VIEW, Uri.parse(p.url))
        p.type == "file" && h.localUri != null -> Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse(h.localUri), file?.mime ?: "*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        else -> null
    }
    val copyAction: (() -> Unit)? = copyText?.let { t -> ({ copy(ctx, t) }) }
    val openAction: (() -> Unit)? = openIntent?.let { i -> ({ open(ctx, i) }) }
    val downloadAction: (() -> Unit)? = if (p?.type == "file" && h.localUri == null && !h.outgoing && file != null) ({
        Toast.makeText(ctx, "Downloading ${file.name}", Toast.LENGTH_SHORT).show()
        app.scope.launch {
            val push = runCatching { app.api.push(h.id) }.getOrNull() ?: return@launch
            val fileId = push.file_id ?: return@launch
            // Older history items have no key id when the key that was current then opened them: find it again.
            val keyId = h.keyId ?: io.github.kaan88.selfpush.crypto.Keyring.open(app.store.keyring, push.envelope)?.keyId
            io.github.kaan88.selfpush.work.DownloadWorker.enqueue(app, h.id, fileId, file, keyId)
        }
        Unit
    }) else null
    val deleteAction = {
        scope.launch {
            try { app.api.deletePush(h.id) } catch (e: io.github.kaan88.selfpush.net.HttpException) { /* already gone */ } catch (e: Exception) {
                Toast.makeText(ctx, "Couldn't delete: ${e.message}", Toast.LENGTH_LONG).show(); return@launch
            }
            app.handler.onDeleted(h.id)
        }
        Unit
    }
    // Tapping a row does the obvious thing: open a link or a saved file, fetch a file, copy a note.
    val primary = openAction ?: downloadAction ?: copyAction

    Card(
        Modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.large,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
    ) {
        Row(
            Modifier.fillMaxWidth().then(if (primary != null) Modifier.clickable(onClick = primary) else Modifier)
                .padding(start = 12.dp, top = 12.dp, bottom = 12.dp, end = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            when {
                p == null -> IconTile(R.drawable.ic_key, MaterialTheme.colorScheme.error, MaterialTheme.colorScheme.errorContainer)
                p.type == "link" -> IconTile(R.drawable.ic_link)
                p.type == "file" -> IconTile(R.drawable.ic_file)
                else -> IconTile(R.drawable.ic_note)
            }
            Column(Modifier.weight(1f).padding(top = 2.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                when {
                    p == null -> Text("Can't decrypt this push (wrong key?)", color = MaterialTheme.colorScheme.error)
                    else -> {
                        p.title?.takeIf { it.isNotBlank() }?.let {
                            Text(it, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                        }
                        val main = when (p.type) {
                            "link" -> p.url.orEmpty()
                            "file" -> file?.path ?: file?.name ?: "file"
                            else -> p.body.orEmpty()
                        }
                        Text(main, maxLines = if (p.type == "note") 6 else 2, overflow = TextOverflow.Ellipsis,
                            style = MaterialTheme.typography.bodyMedium,
                            color = if (p.type == "link") MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface)
                        if (p.type == "link" && !p.body.isNullOrEmpty()) {
                            Text(p.body, style = MaterialTheme.typography.bodySmall, maxLines = 3, overflow = TextOverflow.Ellipsis)
                        }
                        val thumb = remember(h.id) { if (p.type == "file") Thumbs.decode(file?.thumb)?.asImageBitmap() else null }
                        thumb?.let {
                            Image(it, contentDescription = file?.name, contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxWidth().heightIn(max = 200.dp).clip(MaterialTheme.shapes.medium))
                        }
                    }
                }
                val details = buildList {
                    add(who); add(whenText)
                    file?.size?.let { add(android.text.format.Formatter.formatShortFileSize(ctx, it)) }
                    if (p?.type == "file" && h.localUri != null) add("saved")
                }
                Text(details.joinToString(" · "), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Box {
                IconButton(onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, "More") }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    openAction?.let { a ->
                        DropdownMenuItem(text = { Text("Open") }, leadingIcon = { Icon(painterResource(R.drawable.ic_open), null) },
                            onClick = { menu = false; a() })
                    }
                    copyAction?.let { a ->
                        DropdownMenuItem(text = { Text("Copy") }, leadingIcon = { Icon(painterResource(R.drawable.ic_copy), null) },
                            onClick = { menu = false; a() })
                    }
                    downloadAction?.let { a ->
                        DropdownMenuItem(text = { Text("Download") }, leadingIcon = { Icon(painterResource(R.drawable.ic_download), null) },
                            onClick = { menu = false; a() })
                    }
                    DropdownMenuItem(text = { Text("Delete everywhere") }, leadingIcon = { Icon(Icons.Filled.Delete, null) },
                        onClick = { menu = false; deleteAction() })
                }
            }
        }
    }
}

private fun copy(ctx: android.content.Context, s: String) {
    ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("selfpush", s))
    if (Build.VERSION.SDK_INT < 33) Toast.makeText(ctx, "Copied", Toast.LENGTH_SHORT).show()
}

private fun open(ctx: android.content.Context, i: Intent) {
    try { ctx.startActivity(i) } catch (e: Exception) { Toast.makeText(ctx, "No app can open this", Toast.LENGTH_SHORT).show() }
}

private fun kindLabel(d: Device) = when {
    d.kind == "android" -> "Android"
    d.name.contains("(web)") -> "Web"
    d.kind == "browser" -> "Browser extension"
    else -> d.kind
}

@Composable
private fun DevicesTab(devices: List<Device>, onChanged: () -> Unit, onSignedOut: () -> Unit) {
    val app = App.instance
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var confirm by remember { mutableStateOf<Device?>(null) }
    var confirmRoll by remember { mutableStateOf(false) }
    var rollResult by remember { mutableStateOf<String?>(null) }
    var rolling by remember { mutableStateOf(false) }
    val missing = remember(devices) { KeyRoller.split(devices).second.map { it.id }.toSet() }

    /** Rolls a new key to the remaining devices (docs/key-rotation.md) and says who must pair again. */
    fun roll(reason: String) {
        rolling = true
        scope.launch {
            rollResult = try {
                val r = KeyRoller.roll()
                val names = { l: List<Device> -> l.joinToString { "\"${it.name}\"" } }
                buildString {
                    append(reason).append(" New key sent to ").append(if (r.sent.isEmpty()) "no other device" else names(r.sent)).append('.')
                    if (r.missing.isNotEmpty()) append(" ").append(names(r.missing))
                        .append(" can't take a new key yet (older app, or not opened since), so pair them again with this phone's pairing code.")
                }
            } catch (e: Exception) {
                "Couldn't roll a new key: ${e.message}. Try again with \"Roll a new key\"."
            }
            rolling = false
            onChanged()
        }
    }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item {
            Text("Every device signed in to your account. Revoke one you lost or no longer use.",
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 4.dp, bottom = 4.dp))
        }
        items(devices, key = { it.id }) { d ->
            val self = d.id == app.store.deviceId
            Card(
                Modifier.fillMaxWidth(),
                shape = MaterialTheme.shapes.large,
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
            ) {
                Row(Modifier.padding(start = 12.dp, top = 12.dp, bottom = 12.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    IconTile(if (d.kind == "android") R.drawable.ic_phone else R.drawable.ic_computer)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(d.name, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false))
                            if (self) Text("This phone", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onPrimaryContainer,
                                modifier = Modifier.clip(RoundedCornerShape(50)).background(MaterialTheme.colorScheme.primaryContainer)
                                    .padding(horizontal = 8.dp, vertical = 2.dp))
                        }
                        Text(kindLabel(d) + " · added " + DateUtils.getRelativeTimeSpanString(d.created),
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (d.id in missing) Text("Needs to be paired again after a key change",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                    }
                    TextButton({ confirm = d }, colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error)) {
                        Text(if (self) "Sign out" else "Revoke")
                    }
                }
            }
        }
        item {
            SectionTitle("Encryption key")
        }
        item {
            SoftCard {
                Text("Rolling a new key means a lost copy of the old one can't read new pushes. Your other devices get the new key automatically.",
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                rollResult?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
                OutlinedButton({ confirmRoll = true }, enabled = !rolling, modifier = Modifier.fillMaxWidth()) {
                    Icon(painterResource(R.drawable.ic_key), null, Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(if (rolling) "Rolling a new key…" else "Roll a new key")
                }
            }
        }
    }
    confirm?.let { d ->
        val self = d.id == app.store.deviceId
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(if (self) "Sign out this phone?" else "Revoke ${d.name}?") },
            text = {
                Text(if (self) "This phone will be signed out and stop receiving pushes."
                else "It will be signed out, and your other devices get a new encryption key, so a copy of the old key can't read new pushes.")
            },
            confirmButton = {
                TextButton({
                    confirm = null
                    scope.launch {
                        try {
                            if (self) { Account.signOut(ctx); onSignedOut() } else { app.api.revoke(d.id); roll("\"${d.name}\" was revoked.") }
                        } catch (e: Exception) { Toast.makeText(ctx, e.message, Toast.LENGTH_LONG).show() }
                    }
                }) { Text(if (self) "Sign out" else "Revoke") }
            },
            dismissButton = { TextButton({ confirm = null }) { Text("Cancel") } },
        )
    }
    if (confirmRoll) AlertDialog(
        onDismissRequest = { confirmRoll = false },
        title = { Text("Roll a new key?") },
        text = { Text("Your other devices get it automatically. Devices with an older app must be paired again.") },
        confirmButton = { TextButton({ confirmRoll = false; roll("Done.") }) { Text("Roll") } },
        dismissButton = { TextButton({ confirmRoll = false }) { Text("Cancel") } },
    )
}

@Composable
private fun SettingsTab(onSignedOut: () -> Unit) {
    val app = App.instance
    val store = app.store
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var showPairing by remember { mutableStateOf(false) }
    var direct by remember { mutableStateOf(store.directConnection) }
    var rePair by remember { mutableStateOf(false) }
    var tick by remember { mutableIntStateOf(0) }
    val scanner = rememberScanner { text ->
        try { applyPairing(text); Toast.makeText(ctx, "Key updated", Toast.LENGTH_SHORT).show() } catch (e: Exception) {
            Toast.makeText(ctx, e.message, Toast.LENGTH_LONG).show()
        }
    }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SectionTitle("Relay")
        SoftCard {
            Text(store.server.orEmpty(), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
        }

        SectionTitle("Add a device")
        SoftCard {
            Text("Show the pairing code to a new device, or approve it when it asks to join.",
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Button({ showPairing = true }, Modifier.fillMaxWidth()) { Text("Show pairing code") }
            OutlinedButton({ rePair = true }, Modifier.fillMaxWidth()) { Text("Pair again with another device's code") }
        }

        SectionTitle("Wake-ups")
        key(tick) {
            SoftCard {
                val mode = when (store.wakeMode) {
                    "google" -> "Through Google Play services (no Firebase; content stays end-to-end encrypted)"
                    "unifiedpush" -> "UnifiedPush"
                    "direct" -> "Direct connection"
                    else -> "None: the app only catches up when opened"
                }
                Text(mode, style = MaterialTheme.typography.bodyMedium)
                store.wakeProblem?.takeIf { store.wakeMode != "google" }?.let {
                    Text("Play services push unavailable ($it). Without Play services, install a UnifiedPush distributor (e.g. ntfy) or turn on the direct connection.",
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(end = 12.dp)) {
                        Text("Direct connection", style = MaterialTheme.typography.titleSmall)
                        Text("Keeps a connection to the relay open in a foreground service. Uses more battery.",
                            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Switch(direct, { direct = it; Wakeups.setDirect(ctx, it); tick++ })
                }
                TextButton({ Wakeups.start(ctx, force = true); Toast.makeText(ctx, "Registering…", Toast.LENGTH_SHORT).show() }) {
                    Text("Register for wake-ups again")
                }
            }
        }

        SectionTitle("Account")
        SoftCard {
            OutlinedButton({ scope.launch { Account.signOut(ctx); onSignedOut() } }, Modifier.fillMaxWidth(),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.error)) { Text("Sign out") }
        }
        Text("selfpush ${io.github.kaan88.selfpush.BuildConfig.VERSION_NAME}", style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.align(Alignment.CenterHorizontally).padding(vertical = 16.dp))
    }

    if (showPairing) {
        val uri = pairingUri(store.server.orEmpty(), store.key ?: ByteArray(32))
        val bmp = remember(uri) { qrBitmap(uri) }
        AlertDialog(
            onDismissRequest = { showPairing = false },
            title = { Text("Pairing code") },
            text = {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Image(bmp.asImageBitmap(), "Pairing QR code", Modifier.size(260.dp).clip(MaterialTheme.shapes.medium))
                    Text("Contains your encryption key. Only show it to your own devices.", style = MaterialTheme.typography.bodySmall)
                    SelectionContainer { Text(uri, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall) }
                }
            },
            confirmButton = { TextButton({ copy(ctx, uri) }) { Text("Copy") } },
            dismissButton = { TextButton({ showPairing = false }) { Text("Close") } },
        )
    }
    if (rePair) AlertDialog(
        onDismissRequest = { rePair = false },
        title = { Text("Pair again") },
        text = { Text("Replaces this phone's key with the one in another device's pairing code.") },
        confirmButton = { TextButton({ rePair = false; scanner.launch(scanOptions()) }) { Text("Scan") } },
        dismissButton = { TextButton({ rePair = false }) { Text("Cancel") } },
    )
}
