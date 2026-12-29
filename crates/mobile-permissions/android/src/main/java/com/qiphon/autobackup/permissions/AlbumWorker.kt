package com.qiphon.autobackup.permissions

import android.Manifest.permission
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.provider.DocumentsContract
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import android.provider.MediaStore
import androidx.work.*
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.JSObject
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal fun walkDocuments(c: Context, tree: Uri, visit: (Uri, String) -> Unit) {
    val root = DocumentsContract.getTreeDocumentId(tree)
    val remaining = ArrayDeque<String>().apply { add(root) }
    val seen = mutableSetOf(root)
    val columns = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE)
    while (remaining.isNotEmpty()) {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, remaining.removeFirst())
        checkNotNull(c.contentResolver.query(children, columns, null, null, null)).use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0)
                if (!seen.add(id)) continue
                if (cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) {
                    remaining.add(id)
                } else {
                    visit(DocumentsContract.buildDocumentUriUsingTree(tree, id),
                        (cursor.getString(1) ?: "file"))
                }
            }
        }
    }
}

@InvokeArg
class AlbumOptions {
    lateinit var folder: String
    var mode: String? = null
}

// Cancelling the current transfer must not cancel future hourly checks.
class AlbumScheduleWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        AlbumWorker.enqueue(applicationContext, ExistingWorkPolicy.KEEP)
        return Result.success()
    }
}

class AlbumWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    companion object {
        private const val PERIODIC = "album-periodic"
        private const val NOW = "album-now"
        private val running = AtomicBoolean(false)
        private fun prefs(c: Context) = c.getSharedPreferences("album-sync", Context.MODE_PRIVATE)
        private fun settings(c: Context) = c.getSharedPreferences("album-network", Context.MODE_PRIVATE)
        private fun mobile(c: Context) = settings(c).getBoolean("allowMobile", false)

        private fun network(c: Context): Constraints {
            val builder = Constraints.Builder()
            if (!mobile(c) && Build.VERSION.SDK_INT >= 28) {
                val wifi = NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .build()
                builder.setRequiredNetworkRequest(wifi, NetworkType.CONNECTED)
            } else builder.setRequiredNetworkType(NetworkType.CONNECTED)
            return builder.build()
        }

        private fun schedule(c: Context) {
            hourly(c)
            enqueue(c, ExistingWorkPolicy.REPLACE)
        }

        fun enqueue(c: Context, policy: ExistingWorkPolicy) {
            val generation = prefs(c).getString("generation", null) ?: return
            WorkManager.getInstance(c).enqueueUniqueWork(NOW, policy,
                OneTimeWorkRequest.Builder(AlbumWorker::class.java).setConstraints(network(c))
                    .setInputData(workDataOf("generation" to generation)).build()).result.get()
        }

        private fun allowed(c: Context, mode: String): Boolean {
            val permissions = if (Build.VERSION.SDK_INT < 33) listOf(permission.READ_EXTERNAL_STORAGE)
            else when (mode) {
                "images" -> listOf(permission.READ_MEDIA_IMAGES)
                "videos" -> listOf(permission.READ_MEDIA_VIDEO)
                else -> listOf(permission.READ_MEDIA_IMAGES, permission.READ_MEDIA_VIDEO)
            }
            return permissions.all { c.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }
        }

        private fun hourly(c: Context) {
            val work = PeriodicWorkRequest.Builder(AlbumScheduleWorker::class.java, 1, TimeUnit.HOURS)
                .setConstraints(network(c)).setInitialDelay(1, TimeUnit.HOURS).build()
            WorkManager.getInstance(c).enqueueUniquePeriodicWork(PERIODIC,
                ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE, work)
            prefs(c).edit().putBoolean("hourlyBatches", true).apply()
        }

        private fun release(c: Context, tree: String?) {
            if (tree != null) runCatching {
                c.contentResolver.releasePersistableUriPermission(Uri.parse(tree), Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
        }

        fun disable(c: Context) {
            release(c, prefs(c).getString("tree", null))
            prefs(c).edit().clear().commit()
            val manager = WorkManager.getInstance(c)
            manager.cancelUniqueWork(PERIODIC)
            manager.cancelUniqueWork(NOW)
            synchronized(running) {
                if (!running.get()) AlbumQueue.discard(c)
            }
        }

        // A new destination invalidates upload checkpoints but keeps the local
        // tree grant and media selection, including tree-only schedules.
        internal fun changeDestination(c: Context, folder: String): Boolean {
            val p = prefs(c)
            if (!p.contains("generation") || p.getString("folder", null) == folder) return false
            check(p.edit().putString("folder", folder)
                .putString("generation", UUID.randomUUID().toString())
                .putString("message", if (mobile(c)) "等待联网后扫描。" else "等待 Wi-Fi 后扫描。").commit())
            return true
        }

        fun configure(c: Context, args: AlbumOptions, picked: Uri? = null): JSObject {
            val p = prefs(c)
            if (args.mode == "destination" && changeDestination(c, args.folder)) schedule(c)
            if (args.mode == "stopOnce") {
                WorkManager.getInstance(c).cancelUniqueWork(NOW).result.get()
                p.edit().putString("message", "已停止本次自动备份，下次检查将继续。").apply()
            }
            val networkChange = args.mode == "allowMobile" || args.mode == "wifiOnly"
            if (networkChange) {
                check(settings(c).edit().putBoolean("allowMobile", args.mode == "allowMobile").commit())
                if (p.contains("generation")) {
                    p.edit().putString("generation", UUID.randomUUID().toString())
                        .putString("message", if (mobile(c)) "等待联网后扫描。" else "等待 Wi-Fi 后扫描。").apply()
                    schedule(c)
                }
            }
            val previous = p.getString("tree", null)
            val tree = when (args.mode) {
                "pickFolder" -> requireNotNull(picked).toString()
                "removeFolder", "off" -> null
                else -> previous
            }
            val mode = if (networkChange || args.mode == "stopOnce" || args.mode == "destination") null else when (args.mode) {
                "pickFolder", "removeFolder" -> p.getString("mode", "off") ?: "off"
                "mediaOff" -> "off"
                else -> args.mode
            }
            if (mode == "off" && tree == null) disable(c)
            else if (mode != null) {
                require(mode in listOf("images", "videos", "both", "off"))
                if (mode != "off" && args.mode == mode) check(allowed(c, mode))
                check(JSONObject(checkNotNull(BaiduAuthStore(c).read())).has("app"))
                if (picked != null) {
                    c.contentResolver.takePersistableUriPermission(picked, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                p.edit().putString("tree", tree).putString("mode", mode).putString("folder", args.folder)
                    .putString("generation", UUID.randomUUID().toString())
                    .putString("message", if (mobile(c)) "已开启，等待联网后扫描。" else "已开启，等待 Wi-Fi 后扫描。").commit()
                if (previous != tree) release(c, previous)
                schedule(c)
            }
            if (mode == null && p.contains("generation") && !p.getBoolean("hourlyBatches", false)) hourly(c)
            return JSObject().apply {
                put("running", running.get())
                put("allowMobile", mobile(c))
                put("lastCheck", p.getLong("lastCheck", 0L))
                put("lastUpload", p.getLong("lastUpload", 0L))
                p.getString("tree", null)?.let {
                    put("treeName", DocumentsContract.getTreeDocumentId(Uri.parse(it))
                        .substringAfterLast('/').substringAfterLast(':').ifBlank { "已授权文件夹" })
                }
                put("mode", p.getString("mode", "off"))
                put("message", p.getString("message", ""))
            }
        }
    }

    private external fun transfer(request: String): String
    private val notice by lazy { AlbumNotification(applicationContext, id) }

    // Called from Rust between hash and upload batches on the worker thread.
    private fun onUploadProgress(bytes: Long): Boolean {
        if (!valid() || !online()) return false
        notice.advance(bytes)
        return true
    }

    override fun onStopped() {
        TransferHistory.stopped(applicationContext, stopReason)
        if (generation != null && generation == p.getString("generation", null)) {
            p.edit().putString("message", "本次自动备份已停止，未完成的文件将在下次检查时继续。").apply()
        }
        super.onStopped()
    }
    private val p = prefs(applicationContext)
    private val generation = p.getString("generation", null)
    private val folder = p.getString("folder", null)
    private fun valid() = !isStopped && generation != null && generation == p.getString("generation", null)
    private fun online(): Boolean = runCatching {
        val manager = applicationContext.getSystemService(ConnectivityManager::class.java) ?: return false
        val caps = manager.getNetworkCapabilities(manager.activeNetwork ?: return false) ?: return false
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) && uploadNetworkAllowed(
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR),
            mobile(applicationContext)
        )
    }.getOrDefault(false)

    private fun waiting(): Result {
        report(if (mobile(applicationContext)) "等待 Wi-Fi 或移动网络。" else "等待 Wi-Fi，已暂停自动上传。")
        return Result.retry()
    }

    private fun report(text: String) {
        if (valid()) p.edit().putString("message", text).apply()
    }

    private fun call(op: String, setup: JSONObject.() -> Unit): JSONObject {
        check(valid())
        if (op != "name") check(online())
        val request = JSONObject().put("op", op).put("folder", folder).apply(setup)
            .put("logRoot", applicationContext.applicationInfo.dataDir)
        return JSONObject(transfer(request.toString()))
    }

    override fun doWork(): Result {
        if (!valid() || (inputData.getString("generation") ?: generation) != generation) return Result.success()
        synchronized(running) {
            if (!running.compareAndSet(false, true)) return Result.retry()
        }
        val started = SystemClock.elapsedRealtime()
        var pending: AlbumQueue? = null
        try {
            if (!online()) return waiting()
            val c = applicationContext
            val mode = p.getString("mode", "off") ?: return Result.success()
            val tree = p.getString("tree", null)?.let { Uri.parse(it) }
            val media = mode != "off" && allowed(c, mode)
            if (!media && tree == null) {
                report("缺少相册权限，请在下方管理访问。")
                return Result.success()
            }
            System.loadLibrary("autobackup_lib")
            report("正在核对网盘文件名…")
            val known = HashSet<String>()
            var failed = 0
            val token = try {
                val store = BaiduAuthStore(c)
                val original = checkNotNull(store.read())
                if (JSONObject(original).isNull("tokens")) {
                    report("请重新授权百度网盘。")
                    error("auth")
                }
                val refreshed = call("refresh") { put("record", original) }
                val record = refreshed.optString("record", original)
                if (record != original) synchronized(BaiduAuthStore::class.java) {
                    check(valid() && store.read() == original)
                    store.write(record)
                }
                val refreshedToken = JSONObject(record).getJSONObject("tokens").getString("access_token")
                var offset = 0
                do {
                    val page = call("list") { put("token", refreshedToken); put("offset", offset) }
                    val names = page.getJSONArray("names")
                    for (i in 0 until names.length()) known.add(names.getString(i))
                    offset += 100
                } while (page.getBoolean("more"))
                refreshedToken
            } catch (_: Exception) {
                failed++
                null
            }
            val errors = mutableSetOf<String>()
            fun failedAuth(entry: JSONObject): Boolean {
                failed++
                CloudTargets.status(c, entry.getString("id"), "授权刷新失败，请检查网络或重新添加")
                return false
            }
            val targets = try {
                CloudTargets.active(c)
            } catch (_: Exception) {
                failed++
                emptyList()
            }.filter { entry ->
                if (entry.getString("provider") == "baidu") try {
                    val original = entry.getString("secret")
                    val updated = call("refresh") { put("record", original) }.optString("record", original)
                    if (original != updated) CloudTargets.rotate(c, entry.getString("id"), updated)
                    entry.put("secret", JSONObject(updated).getJSONObject("tokens").getString("access_token"))
                    true
                } catch (_: Exception) {
                    failedAuth(entry)
                } else if (entry.getString("provider") != "onedrive") true
                else try {
                    val fresh = call("renew") { put("target", entry) }
                    if (!fresh.isNull("refresh")) {
                        CloudTargets.rotate(c, entry.getString("id"), fresh.getString("refresh"))
                    }
                    entry.put("secret", fresh.getString("access"))
                    true
                } catch (_: Exception) {
                    failedAuth(entry)
                }
            }
            if (token == null && targets.isEmpty()) {
                if (!online()) return waiting()
                report("请检查网络及云盘授权。")
                return Result.retry()
            }
            val images = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            val videos = MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            val collections = if (!media) emptyList() else when (mode) {
                "images" -> listOf(images)
                "videos" -> listOf(videos)
                else -> listOf(images, videos)
            }
            val columns = arrayOf(MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME,
                MediaStore.MediaColumns.DATE_MODIFIED, MediaStore.MediaColumns.SIZE)
            val resolver = c.contentResolver
            val scope = "${checkNotNull(generation)}:$media"
            val queue = AlbumQueue(c, scope)
            pending = queue
            var processed = 0
            var total = 0
            var transfers = 0
            var saved = 0
            var skipped = 0
            val database = File(c.noBackupFilesDir, "cloud-tasks.sqlite").absolutePath
            fun upload(item: AlbumQueue.Item) {
                val (_, uri, name, version) = item
                check(valid())
                val key = call("name") { put("name", name) }.getString("name")
                val primary = token != null && !known.contains(key)
                fun cloud(op: String, target: JSONObject, file: File? = null) = call(op) {
                    put("asset", uri.toString()); put("version", version); put("name", name)
                    put("target", target); put("db", database)
                    if (file != null) put("path", file.absolutePath)
                }
                val pending = targets.filter { target ->
                    try {
                        cloud("plan", target).getBoolean("pending")
                    } catch (_: Exception) { errors.add(target.getString("id")); failed++; false }
                }
                if (!primary && pending.isEmpty()) { skipped++; return }
                report("后台上传 · 已处理 $processed/$total · $name")
                notice.start(this, processed, total)
                transfers++
                val file = queue.staging()
                fun send(block: () -> Unit) {
                    try {
                        check(valid())
                        block()
                        saved++
                        if (valid()) p.edit().putLong("lastUpload", System.currentTimeMillis()).apply()
                    } catch (_: Exception) { failed++ }
                }
                try {
                    checkNotNull(resolver.openInputStream(uri)).use { input ->
                        file.outputStream().use { output ->
                            val buffer = ByteArray(128 * 1024)
                            while (true) {
                                check(valid())
                                val n = input.read(buffer)
                                if (n < 0) break
                                output.write(buffer, 0, n)
                            }
                        }
                    }
                    check(file.length() > 0)
                    if (primary) send {
                        call("upload") {
                            put("token", token); put("path", file.absolutePath); put("name", name)
                            put("remote", item.remote); put("checkpoint", item.checkpoint.absolutePath)
                        }
                        known.add(key)
                    }
                    for (target in pending) {
                        if (CloudTargets.current(c, target.getString("id"))) send {
                            try {
                                cloud("mirror", target, file)
                                notice.advance(file.length())
                            } catch (e: Exception) {
                                errors.add(target.getString("id"))
                                throw e
                            }
                        }
                    }
                } catch (_: Exception) {
                    pending.forEach { errors.add(it.getString("id")) }
                    failed++
                } finally {
                    file.delete()
                }
            }
            if (queue.total() == null) {
                report("正在检查本地文件…")
                try {
                    queue.scan(scope) { add ->
                        for (collection in collections) {
                            checkNotNull(resolver.query(collection, columns, null, null, null)).use { cursor ->
                                while (cursor.moveToNext()) {
                                    check(valid())
                                    add(ContentUris.withAppendedId(collection, cursor.getLong(0)),
                                        cursor.getString(1) ?: continue, "${cursor.getLong(2)}:${cursor.getLong(3)}")
                                }
                            }
                        }
                        if (tree != null) walkDocuments(c, tree) { uri, name ->
                            check(valid())
                            val version = if (targets.isEmpty()) name else runCatching {
                                val fields = arrayOf(DocumentsContract.Document.COLUMN_LAST_MODIFIED,
                                    DocumentsContract.Document.COLUMN_SIZE)
                                resolver.query(uri, fields, null, null, null)?.use {
                                    if (it.moveToFirst()) "${it.getLong(0)}:${it.getLong(1)}" else null
                                }
                            }.getOrNull() ?: name
                            add(uri, name, version)
                        }
                    }
                } catch (_: SecurityException) {
                    report("访问权限已失效，请检查相册权限或重新选择文件夹。")
                    return Result.success()
                }
                if (valid() && (media || mode == "off")) p.edit().putLong("lastCheck", System.currentTimeMillis()).apply()
            }
            total = checkNotNull(queue.total())
            processed = total - queue.remaining()
            var interrupted = false
            val initial = processed
            // Read bounded pages. A large album of already-backed-up photos
            // shouldn't schedule another worker (and cloud listing) per page.
            batch@ while (!interrupted) {
                val items = queue.batch()
                if (items.isEmpty()) break
                for (item in items) {
                    check(valid())
                    if (!online()) return waiting()
                    if ((processed > initial || transfers > 0) &&
                        batchFull(transfers, SystemClock.elapsedRealtime() - started)) break@batch
                    val before = failed
                    val uploaded = saved
                    val ignored = skipped
                    upload(item)
                    check(valid())
                    if (!online()) return waiting()
                    val success = failed == before
                    queue.complete(item, success, saved - uploaded, skipped - ignored)
                    if (success) processed++ else interrupted = true
                }
            }
            if (!valid()) return Result.success()
            if (queue.remaining() > 0) {
                report("自动备份 · 已处理 $processed/$total · ${if (interrupted) "有文件待重试" else "等待下一批"}")
                if (interrupted && processed == initial) {
                    if (runAttemptCount < 2) return Result.retry()
                    // Inaccessible/deleted files must not block discovery of new media.
                    queue.clear()
                    report("部分文件未完成，下次检查时重新扫描。")
                    return Result.success()
                }
                enqueue(c, ExistingWorkPolicy.APPEND_OR_REPLACE)
                return Result.success()
            }
            val (uploaded, ignored) = queue.totals()
            queue.clear()
            for (target in targets) {
                val id = target.getString("id")
                CloudTargets.status(c, id, if (id in errors) "有文件未完成，将重试" else "上次扫描完成")
            }
            val warning = if (!media && mode != "off") " · 缺少相册权限" else ""
            report("上次自动备份 · 上传 $uploaded · 跳过 $ignored · 失败 $failed$warning")
            return if (failed > 0 && runAttemptCount < 2) Result.retry() else Result.success()
        } catch (_: Exception) {
            if (!online()) return waiting()
            report("后台备份中断，请检查网络、存储和授权。系统将重试。")
            return Result.retry()
        } catch (_: LinkageError) {
            report("无法加载备份组件，请重新打开应用。")
            return Result.failure()
        } finally {
            try {
                pending?.close()
            } finally {
                synchronized(running) {
                    running.set(false)
                    if (!p.contains("generation")) AlbumQueue.discard(applicationContext)
                }
            }
        }
    }
}
