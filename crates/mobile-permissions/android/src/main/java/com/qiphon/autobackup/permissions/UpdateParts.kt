package com.qiphon.autobackup.permissions

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import java.io.File
import java.net.URL
import java.util.concurrent.Executors
import javax.net.ssl.HttpsURLConnection

/** Each part has its own file. A retry can resume from the last persisted byte.
 * UpdateDownload verifies the ordered stream against the GitHub SHA-256 before installation. */
class UpdateParts(context: Context, params: WorkerParameters) : Worker(context, params) {
    internal class Stats {
        @Volatile var routes: UpdateRoutes? = null
        val active = java.util.concurrent.atomic.AtomicInteger()
        val bytes = java.util.concurrent.atomic.AtomicLong()
    }

    companion object {
        internal val running = java.util.concurrent.ConcurrentHashMap<java.util.UUID, Stats>()

        internal fun files(dir: File, size: Long): List<File> {
            val count = ((size - 1) / 1048576 + 1).coerceIn(1L, 128L).toInt()
            return List(count) { File(dir, "chunk-$it") }
        }
    }

    private fun request(source: String, first: Long, last: Long, size: Long, probe: Boolean = false): HttpsURLConnection {
        var url = URL(source)
        val originalHost = url.host
        val artifact = ActionArchive.accepts(source)
        repeat(8) {
            require(url.protocol == "https" && url.userInfo == null)
            check(!isStopped && !Thread.currentThread().isInterrupted)
            require(url.host == originalHost || url.host == "github.com" ||
                url.host.endsWith(".githubusercontent.com") ||
                (artifact && url.host.endsWith(".blob.core.windows.net")))
            val conn = url.openConnection() as HttpsURLConnection
            try {
                conn.instanceFollowRedirects = false
                conn.connectTimeout = if (probe) 2000 else 8000
                conn.readTimeout = if (probe) 2000 else 12000
                conn.useCaches = false
                conn.setRequestProperty("Accept-Encoding", "identity")
                conn.setRequestProperty("Range", "bytes=$first-$last")
                when (conn.responseCode) {
                    206 -> {
                        check(conn.getHeaderField("Content-Range") == "bytes $first-$last/$size")
                        require(conn.getHeaderField("Content-Encoding").orEmpty().let { it.isEmpty() || it.equals("identity", true) })
                        return conn
                    }
                    301, 302, 303, 307, 308 -> url = URL(url, checkNotNull(conn.getHeaderField("Location")))
                    else -> error("Range unavailable")
                }
            } catch (e: Exception) {
                conn.disconnect()
                throw e
            }
            conn.disconnect()
        }
        error("Too many redirects")
    }

    override fun doWork(): Result {
        val url = inputData.getString("url") ?: return Result.failure()
        val size = inputData.getLong("size", 0)
        val artifact = ActionArchive.accepts(url)
        if (size < 4 || (!artifact && !url.startsWith("https://github.com/qiphon/autobackup/releases/download/"))) return Result.failure()
        val dir = File(applicationContext.cacheDir, "updates/$id")
        dir.mkdirs()
        val installed = File(applicationContext.applicationInfo.sourceDir)
        val mirror = inputData.getString("mirror").orEmpty()
        val spans = if (artifact) listOf(ApkBlocks.Span(0, size, null)) else try {
            ApkBlocks.plan(url, size, installed, mirror)
        } catch (_: Exception) {
            listOf(ApkBlocks.Span(0, size, null))
        }
        val reused = spans.filter { it.source != null }.sumOf { it.end - it.start }
        File(dir, "reused").writeText(reused.toString())
        val files = files(dir, size)
        val lanes = ((size - reused) / 4194304 + 4).coerceIn(4L, 8L).toInt()
        val pool = Executors.newFixedThreadPool(lanes)
        val stats = Stats()
        running[id] = stats
        val resolved = java.util.concurrent.ConcurrentHashMap<String, String>()
        return try {
            val routes = if (artifact || reused == size) UpdateRoutes(url, emptyList()) else {
                UpdateRoutes.select(url, mirror) { source ->
                    val length = minOf(size, 65536L).toInt()
                    val conn = request(source, 0, length - 1L, size, probe = true)
                    try {
                        val sample = ByteArray(length)
                        java.io.DataInputStream(conn.inputStream).use { it.readFully(sample) }
                        require(sample[0] == 0x50.toByte() && sample[1] == 0x4b.toByte() &&
                            sample[2] == 3.toByte() && sample[3] == 4.toByte())
                        resolved[source] = conn.url.toString()
                    } finally { conn.disconnect() }
                }
            }
            stats.routes = routes
            val tasks = files.mapIndexed { part, file ->
                pool.submit<Boolean> {
                    val start = size * part / files.size
                    val end = size * (part + 1) / files.size
                    check(!isStopped && file.length() <= end - start)
                    if (file.length() == end - start) return@submit true
                    java.io.RandomAccessFile(installed, "r").use { old ->
                        var cursor = start + file.length()
                        val buffer = ByteArray(65536)
                        java.io.FileOutputStream(file, true).use { out ->
                            fun copy(input: java.io.InputStream, limit: Long) {
                                val began = System.nanoTime()
                                val initial = cursor
                                while (cursor < limit) {
                                    check(!isStopped && !Thread.currentThread().isInterrupted)
                                    val n = input.read(buffer, 0, minOf(limit - cursor, buffer.size.toLong()).toInt())
                                    check(n > 0)
                                    out.write(buffer, 0, n)
                                    cursor += n
                                    stats.bytes.addAndGet(n.toLong())
                                    val seconds = (System.nanoTime() - began) / 1_000_000_000L
                                    if (seconds >= 8 && cursor - initial < seconds * 16384 && cursor < limit)
                                        throw java.io.IOException("Slow range")
                                }
                            }
                            for (span in spans) {
                                val limit = minOf(end, span.end)
                                if (cursor >= limit) continue
                                check(cursor >= span.start && !isStopped)
                                if (span.source != null) {
                                    old.seek(span.source + cursor - span.start)
                                    while (cursor < limit) {
                                        val n = minOf(limit - cursor, buffer.size.toLong()).toInt()
                                        old.readFully(buffer, 0, n)
                                        out.write(buffer, 0, n)
                                        cursor += n
                                    }
                                } else {
                                    var failures = 0
                                    while (cursor < limit) {
                                        check(!isStopped && !Thread.currentThread().isInterrupted)
                                        val source = routes.current
                                        stats.active.incrementAndGet()
                                        try {
                                            val conn = request(resolved[source] ?: source, cursor, limit - 1, size)
                                            try {
                                                resolved[source] = conn.url.toString()
                                                conn.inputStream.use { copy(it, limit) }
                                            } finally { conn.disconnect() }
                                        } catch (e: Exception) {
                                            resolved.remove(source)
                                            routes.failed(source)
                                            failures++
                                            if (failures >= 3 || isStopped) throw e
                                        } finally { stats.active.decrementAndGet() }
                                        if (cursor < limit) Thread.sleep(350L * failures)
                                    }
                                }
                            }
                        }
                    }
                    file.length() == end - start
                }
            }
            check(tasks.all { it.get() })
            if (reused > 0) {
                val hash = java.security.MessageDigest.getInstance("SHA-256")
                val buf = ByteArray(131072)
                for (file in files) file.inputStream().use { input ->
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        hash.update(buf, 0, n)
                    }
                }
                // A mismatched reconstruction triggers the existing full DownloadManager fallback.
                check(ApkBlocks.hex(hash.digest()).equals(inputData.getString("digest"), true))
            }
            Result.success()
        } catch (_: Exception) {
            Result.failure()
        } finally {
            pool.shutdownNow()
            running.remove(id, stats)
        }
    }
}
