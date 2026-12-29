package com.qiphon.autobackup.permissions

internal class TransferProgress {
    private var lastBytes = 0L
    private var lastTime = 0L
    private var rate = 0L

    fun text(now: Long, bytes: Long, done: Long, total: Long): String {
        if (lastTime == 0L || now - lastTime >= 1000) {
            rate = if (lastTime == 0L || bytes < lastBytes) 0 else (bytes - lastBytes) * 1000 / (now - lastTime)
            lastTime = now
            lastBytes = bytes
        }
        val count = if (total > 0) "$done/$total 个文件 · " else ""
        return "$count${size(bytes)} · ${size(rate)}/s"
    }

    private fun size(value: Long) = when {
        value >= 1048576 -> "%.1f MiB".format(value / 1048576.0)
        value >= 1024 -> "%.1f KiB".format(value / 1024.0)
        else -> "$value B"
    }
}

internal fun batchFull(files: Int, elapsedMs: Long) = files >= 32 || elapsedMs >= 7 * 60_000L
