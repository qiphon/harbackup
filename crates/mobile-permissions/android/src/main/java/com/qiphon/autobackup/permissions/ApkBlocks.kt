package com.qiphon.autobackup.permissions

import java.io.File
import java.io.RandomAccessFile
import java.net.URL
import java.security.MessageDigest
import javax.net.ssl.HttpsURLConnection
import org.json.JSONObject

internal object ApkBlocks {
    data class Span(val start: Long, val end: Long, val source: Long?)
    private const val MAX = 524288
    private const val MIN = 65536

    private fun index(url: String): JSONObject {
        var target = URL("$url.blocks")
        val host = target.host
        repeat(8) {
            require(target.protocol == "https" && target.userInfo == null)
            require(target.host == host || target.host == "github.com" ||
                target.host.endsWith(".githubusercontent.com"))
            val conn = target.openConnection() as HttpsURLConnection
            try {
                conn.instanceFollowRedirects = false
                conn.connectTimeout = 8000
                conn.readTimeout = 10000
                when (conn.responseCode) {
                    200 -> {
                        val buffer = ByteArray(2 * 1024 * 1024)
                        var n = 0
                        conn.inputStream.use { stream ->
                            while (n < buffer.size) {
                                val read = stream.read(buffer, n, buffer.size - n)
                                if (read < 0) break
                                n += read
                            }
                        }
                        require(n < buffer.size)
                        return JSONObject(String(buffer, 0, n, Charsets.UTF_8))
                    }
                    301, 302, 303, 307, 308 -> target = URL(target, checkNotNull(conn.getHeaderField("Location")))
                    else -> error("No block map")
                }
            } finally { conn.disconnect() }
        }
        error("Too many redirects")
    }

    fun hex(bytes: ByteArray) = java.math.BigInteger(1, bytes).toString(16).padStart(64, '0')

    fun plan(url: String, size: Long, installed: File, mirror: String = ""): List<Span> {
        val candidates = UpdateRoutes.candidates(url, mirror)
        val map = (listOf(mirror, url) + candidates).distinct().filter { it in candidates }
            .take(4).firstNotNullOfOrNull { source ->
                try {
                    index(source).takeIf { it.getInt("version") == 1 &&
                        it.getLong("size") == size && it.optJSONArray("blocks") != null }
                } catch (_: Exception) { null }
            } ?: error("No valid block map")
        return match(map, size, installed)
    }

    internal fun match(map: JSONObject, size: Long, installed: File): List<Span> {
        val fine = map.optJSONArray("fine")
        val target = fine ?: map.getJSONArray("blocks")
        val minimum = if (fine != null) 4096 else MIN
        val maximum = if (fine != null) 65536 else MAX
        val local = HashMap<Pair<Int,String>,Long>()
        val sha = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(maximum)
        RandomAccessFile(installed, "r").use { file ->
            var start = 0L
            val length = file.length()
            while (start < length) {
                val count = minOf(length - start, maximum.toLong()).toInt()
                file.seek(start)
                file.readFully(buf, 0, count)
                var end = count
                for (i in minimum until count - 1) {
                    if (buf[i] == 0x55.toByte() && (if (fine != null)
                            (buf[i+1].toInt() and 0xf8) == 0xa8 else buf[i+1] == 0xaa.toByte())) {
                        end = i + 2
                        break
                    }
                }
                sha.update(buf, 0, end)
                local[end to hex(sha.digest())] = start
                start += end
            }
        }
        val spans = mutableListOf<Span>()
        var at = 0L
        for (i in 0 until target.length()) {
            val block = target.getJSONArray(i)
            val n = block.getInt(0)
            require(n in 1..maximum && at + n <= size && (n >= minimum || at + n == size))
            val source = local[n to block.getString(1)]
            val prev = spans.lastOrNull()
            if (source == null && prev != null && prev.source == null) {
                spans[spans.lastIndex] = prev.copy(end = at + n)
            } else spans.add(Span(at, at + n, source))
            at += n
        }
        require(at == size)
        // Keep the largest reusable islands between network ranges.
        val ranges = spans.indices.filter { spans[it].source == null }
        val gaps = ranges.zipWithNext().sortedBy { (left, right) ->
            spans[right].start - spans[left].end
        }
        val merge = gaps.take((ranges.size - 64).coerceAtLeast(0)).toMap()
        for ((left, right) in merge.entries.sortedByDescending { it.key }) {
            spans[left] = spans[left].copy(end = spans[right].end)
            spans.subList(left + 1, right + 1).clear()
        }
        // Large native libraries can change almost entirely while several MiB still match.
        val minimumSaving = minOf(size / 10, 1024L * 1024)
        require(spans.filter { it.source != null }.sumOf { it.end - it.start } >= minimumSaving)
        return spans
    }
}
