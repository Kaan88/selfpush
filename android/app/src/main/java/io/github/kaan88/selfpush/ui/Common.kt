package io.github.kaan88.selfpush.ui

import android.content.Context
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import androidx.compose.foundation.layout.Box
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextOverflow
import io.github.kaan88.selfpush.R
import io.github.kaan88.selfpush.App
import io.github.kaan88.selfpush.crypto.FileGroup
import io.github.kaan88.selfpush.crypto.b64urlEncode
import io.github.kaan88.selfpush.crypto.randomBytes
import io.github.kaan88.selfpush.net.Device
import io.github.kaan88.selfpush.work.UploadWorker
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Who gets the push: "All devices" (null) or one device. */
@Composable
fun TargetPicker(devices: List<Device>, selected: String?, onSelect: (String?) -> Unit, modifier: Modifier = Modifier) {
    var open by remember { mutableStateOf(false) }
    val me = App.instance.store.deviceId
    val others = devices.filter { it.id != me }
    Box(modifier) {
        AssistChip(
            onClick = { open = true },
            label = { Text(others.firstOrNull { it.id == selected }?.name ?: "All devices", maxLines = 1, overflow = TextOverflow.Ellipsis) },
            leadingIcon = { Icon(painterResource(R.drawable.ic_devices), null, Modifier.size(AssistChipDefaults.IconSize)) },
            trailingIcon = { Icon(Icons.Filled.ArrowDropDown, "Choose who gets it", Modifier.size(AssistChipDefaults.IconSize)) },
        )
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
suspend fun queueFileUpload(ctx: Context, uri: Uri, target: String?, title: String? = null,
                            relPath: String? = null, group: FileGroup? = null) = withContext(Dispatchers.IO) {
    val cr = ctx.contentResolver
    var name = "file"
    cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
        if (c.moveToFirst() && !c.isNull(0)) name = c.getString(0)
    }
    if (name == "file") uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() }?.let { name = it }
    val mime = cr.getType(uri) ?: "application/octet-stream"
    val dest = UploadWorker.newCacheFile(ctx)
    (cr.openInputStream(uri) ?: error("cannot read $name")).use { input -> dest.outputStream().use { input.copyTo(it) } }
    UploadWorker.enqueue(ctx, dest.path, name, mime, target, title, relPath, group)
    name
}

/** A file to send and, for files from a folder, its path inside that folder. */
data class Outgoing(val uri: Uri, val relPath: String? = null)

/** Queues several files as one group (one push each); returns how many were queued. */
suspend fun queueFileUploads(ctx: Context, files: List<Outgoing>, target: String?): Int {
    val groupId = if (files.size > 1) b64urlEncode(randomBytes(9)) else null
    var queued = 0
    files.forEachIndexed { i, f ->
        queueFileUpload(ctx, f.uri, target, relPath = f.relPath, group = groupId?.let { FileGroup(it, i, files.size) })
        queued++
    }
    return queued
}

/** Most files one folder send takes. */
const val FOLDER_MAX_FILES = 500

/** Lists the files in a folder picked with OpenDocumentTree, with paths that start with the folder's name. */
suspend fun listFolder(ctx: Context, tree: Uri): List<Outgoing> = withContext(Dispatchers.IO) {
    val cr = ctx.contentResolver
    val out = mutableListOf<Outgoing>()
    val cols = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE)
    fun walk(docId: String, prefix: String, depth: Int) {
        if (depth > 8 || out.size >= FOLDER_MAX_FILES) return
        cr.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId), cols, null, null, null)?.use { c ->
            while (c.moveToNext() && out.size < FOLDER_MAX_FILES) {
                val id = c.getString(0) ?: continue
                val name = c.getString(1)?.takeIf { it.isNotBlank() } ?: continue
                if (c.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) walk(id, "$prefix$name/", depth + 1)
                else out += Outgoing(DocumentsContract.buildDocumentUriUsingTree(tree, id), "$prefix$name")
            }
        }
    }
    val rootId = DocumentsContract.getTreeDocumentId(tree)
    var rootName = "folder"
    cr.query(DocumentsContract.buildDocumentUriUsingTree(tree, rootId), arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
        ?.use { c -> if (c.moveToFirst() && !c.isNull(0)) rootName = c.getString(0) }
    walk(rootId, "$rootName/", 0)
    out
}

suspend fun loadDevices(): List<Device> {
    val app = App.instance
    return app.api.devices().also { app.handler.rememberDevices(it) }
}
