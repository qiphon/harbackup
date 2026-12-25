package com.qiphon.autobackup.permissions

import android.app.DownloadManager
import androidx.work.*
import java.util.UUID
import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.JSObject
import java.io.File
import java.security.MessageDigest

@InvokeArg
class UpdateArgs {
    var mirror: String = ""
    lateinit var url: String
    lateinit var digest: String
    lateinit var tag: String
    lateinit var build: String
    var size: Long = 0
}

// Accessed on the plugin's serial update executor. The system owns the transfer.
internal class UpdateDownload(private val context: Context) {
    private val work by lazy { WorkManager.getInstance(context) }
    private val workerId get() = prefs.getString("worker", null)?.let { UUID.fromString(it) }
    private fun parts(uuid: UUID) = UpdateParts.files(File(context.cacheDir, "updates/$uuid"), prefs.getLong("size", 0))

    private val prefs = context.getSharedPreferences("update_download", Context.MODE_PRIVATE)
    private val manager by lazy { requireNotNull(context.getSystemService(DownloadManager::class.java)) }
    private val id get() = prefs.getLong("id", -1L)
    val apk = File(context.cacheDir, "updates/verified.apk")

    fun enqueue(args: UpdateArgs) {
        require(ActionArchive.accepts(args.url) || args.url.startsWith("https://github.com/qiphon/autobackup/releases/download/"))
        require(args.digest.matches(Regex("[a-fA-F0-9]{64}")) && args.size > 0)
        if ((id >= 0 || workerId != null) && status().optString("phase") != "failed") return
        val request = OneTimeWorkRequest.Builder(UpdateParts::class.java)
            .setInputData(workDataOf("mirror" to args.mirror, "url" to args.url, "size" to args.size, "digest" to args.digest))
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .build()
        check(prefs.edit().putString("worker", request.id.toString()).putString("url", args.url)
            .putLong("size", args.size).putString("tag", args.tag).putString("build", args.build)
            .putString("digest", args.digest).commit())
        try {
            work.enqueue(request).result.get()
        } catch (_: Exception) {
            clear()
            fallback(args)
        }
    }

    private fun fallback(args: UpdateArgs) {
        val request = DownloadManager.Request(Uri.parse(args.url))
            .setTitle("AutoBackup " + args.tag)
            .setDescription("正在下载更新，完成后返回应用安装")
            .setMimeType("application/octet-stream")
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE)
        val task = manager.enqueue(request)
        if (!prefs.edit().putLong("id", task).putString("url", args.url).putLong("size", args.size)
                .putString("tag", args.tag).putString("build", args.build)
                .putString("digest", args.digest).commit()) {
            manager.remove(task)
            error("无法记录下载任务")
        }
    }

    fun clear(manual: Boolean = false) {
        val task = id
        workerId?.let {
            val cancellation = work.cancelWorkById(it)
            if (manual) cancellation.result.get()
            File(context.cacheDir, "updates/$it").deleteRecursively()
        }
        if (manual && task >= 0) manager.remove(task)
        val cleared = prefs.edit().clear().commit()
        if (manual) check(cleared)
        if (!manual && task >= 0) runCatching { manager.remove(task) }
    }

    fun status(): JSObject {
        val task = id
        val result = JSObject()
        val uuid = workerId
        if (task < 0 && uuid == null) return result
        result.put("size", prefs.getLong("size", 0))
        result.put("tag", prefs.getString("tag", ""))
        result.put("build", prefs.getString("build", ""))
        if (uuid != null) {
            val state = work.getWorkInfoById(uuid).get()?.state
            val files = parts(uuid)
            val count = files.sumOf { it.length() }
            val reused = File(context.cacheDir, "updates/$uuid/reused").takeIf { it.isFile }?.readText()?.toLongOrNull() ?: 0L
            result.put("reused", reused)
            UpdateParts.running[uuid]?.let {
                result.put("route", it.routes?.current?.let { source -> Uri.parse(source).host } ?: "测速中")
                result.put("active", it.active.get())
                result.put("networkBytes", it.bytes.get())
            }
            val phase = when (state) {
                WorkInfo.State.SUCCEEDED -> if (count == prefs.getLong("size", 0)) "ready" else "failed"
                WorkInfo.State.RUNNING -> "running"
                WorkInfo.State.ENQUEUED, WorkInfo.State.BLOCKED -> "pending"
                else -> "failed"
            }
            if (phase != "failed") {
                result.put("phase", phase)
                result.put("downloaded", count)
                return result
            }
            val args = UpdateArgs().apply {
                url = checkNotNull(prefs.getString("url", null))
                size = prefs.getLong("size", 0)
                tag = checkNotNull(prefs.getString("tag", null))
                build = checkNotNull(prefs.getString("build", null))
                digest = checkNotNull(prefs.getString("digest", null))
            }
            clear()
            fallback(args)
            return status()
        }
        val cursor = manager.query(DownloadManager.Query().setFilterById(task))
        cursor?.use {
            if (it.moveToFirst()) {
                fun number(column: String) = it.getLong(it.getColumnIndexOrThrow(column))
                result.put("downloaded", number(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR))
                val phase = when (number(DownloadManager.COLUMN_STATUS).toInt()) {
                    DownloadManager.STATUS_SUCCESSFUL -> "ready"
                    DownloadManager.STATUS_PENDING -> "pending"
                    DownloadManager.STATUS_PAUSED -> "paused"
                    DownloadManager.STATUS_RUNNING -> "running"
                    else -> "failed"
                }
                result.put("phase", phase)
                if (phase != "failed") return result
                val reason = number(DownloadManager.COLUMN_REASON).toInt()
                result.put("message", when (reason) {
                    DownloadManager.ERROR_INSUFFICIENT_SPACE -> "存储空间不足，请清理后重试。"
                    else -> "系统下载失败（代码 $reason），请检查网络后重试。"
                })
            }
        }
        if (!result.has("phase")) {
            result.put("phase", "failed")
            result.put("message", "系统下载已取消，请重新下载。")
        }
        clear()
        return result
    }

    fun verify() {
        check(status().optString("phase") == "ready")
        val size = prefs.getLong("size", 0)
        val digest = MessageDigest.getInstance("SHA-256")
        val directory = requireNotNull(apk.parentFile)
        directory.mkdirs()
        val temp = File.createTempFile("update-", ".tmp", directory)
        try {
            val stream = workerId?.let { uuid ->
                java.io.SequenceInputStream(java.util.Collections.enumeration(parts(uuid).map { it.inputStream() }))
            } ?: ParcelFileDescriptor.AutoCloseInputStream(manager.openDownloadedFile(id))
            stream.use { input ->
                temp.outputStream().use { output ->
                    val buffer = ByteArray(128 * 1024)
                    var count = 0L
                    while (true) {
                        val n = input.read(buffer)
                        if (n < 0) break
                        count += n
                        check(count <= size)
                        digest.update(buffer, 0, n)
                        output.write(buffer, 0, n)
                    }
                    check(count == size)
                }
            }
            val hash = digest.digest().joinToString("") { "%02x".format(it) }
            check(hash.equals(prefs.getString("digest", ""), ignoreCase = true))
            if (ActionArchive.accepts(prefs.getString("url", "").orEmpty())) {
                ActionArchive.unpack(temp, apk)
            } else {
                check(temp.renameTo(apk))
            }
        } finally {
            temp.delete()
        }
    }
}
