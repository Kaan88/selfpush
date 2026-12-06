package io.github.kaan88.selfpush.ui

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.net.Device
import io.github.kaan88.selfpush.work.UploadWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** "All devices" (null) or one device. */
@Composable
fun TargetPicker(devices: List<Device>, selected: String?, onSelect: (String?) -> Unit, modifier: Modifier = Modifier) {
    var open by remember { mutableStateOf(false) }
    val me = App.instance.store.deviceId
    val others = devices.filter { it.id != me }
    Box(modifier) {
        OutlinedButton(onClick = { open = true }) {
            Text("To: " + (others.firstOrNull { it.id == selected }?.name ?: "All devices"))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            DropdownMenuItem(text = { Text("All devices") }, onClick = { onSelect(null); open = false })
            others.forEach { d -> DropdownMenuItem(text = { Text(d.name) }, onClick = { onSelect(d.id); open = false }) }
        }
    }
}

/**
 * Copies [uri] into a private cache file and queues the upload. Copying first means the upload
 * does not depend on a temporary URI grant that ends with the sharing activity.
 */
suspend fun queueFileUpload(ctx: Context, uri: Uri, target: String?, title: String? = null) = withContext(Dispatchers.IO) {
    val cr = ctx.contentResolver
    var name = "file"
    cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst() && !c.isNull(0)) name = c.getString(0)
    }
    if (name == "file") uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }?.let { name = it }
    val mime = cr.getType(uri) ?: "application/octet-stream"
    val dest = UploadWorker.newCacheFile(ctx)
    (cr.openInputStream(uri) ?: error("cannot read $name")).use { input -> dest.outputStream().use { input.copyTo(it) } }
    UploadWorker.enqueue(ctx, dest.path, name, mime, target, title)
    name
}

suspend fun loadDevices(): List<Device> {
    val app = App.instance
    return app.api.devices().also { app.handler.rememberDevices(it) }
}
