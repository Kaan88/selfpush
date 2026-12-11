package io.github.kaan88.selfpush.data

/** Where a received file goes inside Downloads/selfpush: the sender's folders, made safe, then the name. */
object Paths {
    private val bad = Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]")

    fun safeName(name: String): String = name.replace(bad, "_").trimStart('.', ' ').trim().take(120).ifBlank { "file" }

    /** Folders from [path] (at most 8, no "." or ".."), and the file name (last part of [path], else [name]). */
    fun split(path: String?, name: String): Pair<List<String>, String> {
        val parts = path.orEmpty().split('/').filter { it.isNotEmpty() && it != "." && it != ".." }.toMutableList()
        val file = safeName(parts.removeLastOrNull() ?: name)
        val dirs = parts.take(8).map { safeName(it).trimEnd('.', ' ') }.filter { it.isNotEmpty() && it != "file" }
        return dirs to file
    }
}
