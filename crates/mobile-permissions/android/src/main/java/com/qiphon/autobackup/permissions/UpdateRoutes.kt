package com.qiphon.autobackup.permissions

import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Only public release URLs are eligible. Never forward signed redirect URLs to a proxy. */
internal class UpdateRoutes(private val origin: String, ranked: List<String>) {
    private val routes = (ranked + origin).distinct()
    private var position = 0
    @Volatile var current = routes.first()
        private set

    @Synchronized fun failed(source: String) {
        if (current != source) return
        position = minOf(position + 1, routes.lastIndex)
        current = routes[position]
    }

    companion object {
        fun candidates(origin: String, mirror: String): List<String> {
            require(Regex("""https://github\.com/qiphon/autobackup/releases/download/v[\w.-]+/autobackup-android-arm64-(debug|preview)\.apk""").matches(origin))
            val candidates = mutableListOf(origin)
            if (mirror.startsWith("https://")) candidates.add(mirror)
            candidates.addAll(dlghtNodes.map { "$it/$origin" })
            return candidates.distinct()
        }

        fun select(origin: String, mirror: String, probe: (String) -> Unit): UpdateRoutes {
            val candidates = candidates(origin, mirror)
            val pool = Executors.newFixedThreadPool(candidates.size)
            val results = ExecutorCompletionService<String?>(pool)
            val ranked = mutableListOf<String>()
            try {
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
                for (source in candidates) results.submit(java.util.concurrent.Callable {
                    try {
                        probe(source)
                        source
                    } catch (_: Exception) { null }
                })
                for (i in candidates.indices) {
                    val remaining = deadline - System.nanoTime()
                    val wait = if (ranked.isEmpty()) remaining else minOf(remaining, 200_000_000L)
                    val result = results.poll(wait, TimeUnit.NANOSECONDS) ?: break
                    result.get()?.let { ranked.add(it) }
                    if (ranked.size == 2) break
                }
            } finally {
                pool.shutdownNow()
            }
            return UpdateRoutes(origin, ranked)
        }
    }
}
