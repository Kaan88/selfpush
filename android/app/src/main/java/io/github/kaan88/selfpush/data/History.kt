package io.github.kaan88.selfpush.data

import android.content.Context
import io.github.kaan88.selfpush.crypto.Payload
import io.github.kaan88.selfpush.crypto.json
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.io.File

@Serializable
data class HistoryItem(
    val id: String,
    val created: Long,
    val sender: String,
    val outgoing: Boolean,
    /** null when the envelope could not be decrypted. */
    val payload: Payload? = null,
    /** content:// or file URI of a downloaded file. */
    val localUri: String? = null,
    /**
     * Id of the key that opened or sealed it (its file needs the same key). Items saved by older versions
     * only have it when that wasn't the then-current key.
     */
    val keyId: String? = null,
    /** While [payload] is null: the envelope and file id, to try again when this phone gets a new key. */
    val envelope: String? = null,
    val fileId: String? = null,
)

/** Last 50 pushes, newest first, in a JSON file. */
class History(context: Context) {
    private val file = File(context.filesDir, "history.json")
    private val _items = MutableStateFlow(load())
    val items: StateFlow<List<HistoryItem>> get() = _items

    private fun load(): List<HistoryItem> = try {
        if (file.isFile) json.decodeFromString(ListSerializer(HistoryItem.serializer()), file.readText()) else emptyList()
    } catch (e: Exception) {
        emptyList()
    }

    private fun save(list: List<HistoryItem>) {
        _items.value = list
        val tmp = File(file.path + ".tmp")
        tmp.writeText(json.encodeToString(ListSerializer(HistoryItem.serializer()), list))
        tmp.renameTo(file)
    }

    fun contains(id: String) = _items.value.any { it.id == id }

    @Synchronized fun add(item: HistoryItem) {
        val list = (_items.value.filter { it.id != item.id } + item).sortedByDescending { it.created }.take(MAX)
        save(list)
    }

    @Synchronized fun update(id: String, f: (HistoryItem) -> HistoryItem) = save(_items.value.map { if (it.id == id) f(it) else it })
    @Synchronized fun remove(id: String) = save(_items.value.filter { it.id != id })
    @Synchronized fun clear() = save(emptyList())

    companion object { const val MAX = 50 }
}
