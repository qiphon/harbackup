package com.qiphon.autobackup.permissions

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.*
import app.tauri.annotation.InvokeArg

@InvokeArg
class TransferArgs {
    lateinit var kind: String
    var id: Long = 0
}

internal fun transferNotice(c: Context, title: String): Notification.Builder {
    val channel = "transfers"
    val builder = if (Build.VERSION.SDK_INT >= 26) {
        c.getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(channel, "备份与局域网传输", NotificationManager.IMPORTANCE_LOW))
        Notification.Builder(c, channel)
    } else {
        @Suppress("DEPRECATION")
        Notification.Builder(c)
    }
    c.packageManager.getLaunchIntentForPackage(c.packageName)?.let {
        builder.setContentIntent(PendingIntent.getActivity(c, 0, it,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
    }
    if (Build.VERSION.SDK_INT >= 31) builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    return builder.setSmallIcon(android.R.drawable.stat_sys_upload)
        .setContentTitle(title).setOngoing(true).setOnlyAlertOnce(true)
        .setVisibility(Notification.VISIBILITY_PRIVATE).setCategory(Notification.CATEGORY_PROGRESS)
}

// The native transfer owns its lifetime. A destroyed Activity or a paused WebView
// is not an instruction to terminate a transfer.
open class TransferService : Service() {
    private enum class Task(val label: String) {
        BACKUP("手动备份"), NEARBY("局域网共享"), WEB("网页互传")
    }
    companion object {
        private const val NOTICE = 4830
        private const val STOP = "stop"
        private const val LEASE = 30 * 60_000L
        fun start(c: Context, args: TransferArgs) {
            val intent = Intent(c, TransferService::class.java)
                .putExtra("kind", args.kind).putExtra("id", args.id)
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(intent) else c.startService(intent)
        }
    }

    protected open external fun progress(id: Long): LongArray?
    protected open external fun cancel(id: Long)
    private val handler = Handler(Looper.getMainLooper())
    private val jobs = mutableMapOf<Long, Task>()
    private val meters = mutableMapOf<Long, TransferProgress>()
    private var cpu: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null
    private var renewAt = 0L
    private var previous = ""
    private var foregroundType = 0

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val id = intent?.getLongExtra("id", 0L) ?: 0L
        if (intent?.action == STOP) {
            if (jobs.containsKey(id)) {
                cancel(id)
                TransferHistory.note(this, "已从通知停止${jobs[id]?.label}")
            }
        } else {
            jobs[id] = when (intent?.getStringExtra("kind")) {
                "nearby" -> Task.NEARBY
                "web" -> Task.WEB
                else -> Task.BACKUP
            }
        }
        refresh(intent?.action != STOP)
        return START_NOT_STICKY
    }

    private fun refresh(start: Boolean) {
        handler.removeCallbacksAndMessages(null)
        val now = SystemClock.elapsedRealtime()
        val rows = mutableListOf<String>()
        var done = 0
        var total = 0
        val entries = jobs.iterator()
        while (entries.hasNext()) {
            val (id, task) = entries.next()
            val label = task.label
            val counts = progress(id)
            if (counts == null && !start) {
                entries.remove()
                meters.remove(id)
                continue
            }
            val (bytes, count, max) = counts ?: longArrayOf(0, 0, 0)
            val meter = meters.getOrPut(id) { TransferProgress() }
            rows += "$label · " + meter.text(now, bytes, count, max)
            if (max > 0) { done = count.toInt(); total = max.toInt() }
        }
        if (jobs.isEmpty()) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return
        }
        val text = rows.joinToString("\n")
        val lan = jobs.values.any { it != Task.BACKUP }
        try {
            if (text != previous || start) {
                val notice = transferNotice(this, "AutoBackup · 传输中")
                for ((id, task) in jobs) {
                    val stop = Intent(this, TransferService::class.java).setAction(STOP).putExtra("id", id)
                    val action = PendingIntent.getService(this, id.toInt(), stop,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                    notice.addAction(Notification.Action.Builder(null, "停止${task.label}", action).build())
                }
                val n = notice.setContentText(rows.first()).setStyle(Notification.BigTextStyle().bigText(text))
                    .setProgress(total, done, total == 0).build()
                var type = if (lan) ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE else 0
                if (jobs.containsValue(Task.BACKUP)) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                // Progress alone must not re-request foreground execution while locked.
                if (!start && foregroundType == type) {
                    getSystemService(NotificationManager::class.java).notify(NOTICE, n)
                } else if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(NOTICE, n, type)
                } else startForeground(NOTICE, n)
                foregroundType = type
                previous = text
            }
            keepAwake(now, lan)
        } catch (_: RuntimeException) {
            TransferHistory.note(this, "系统限制前台传输，请检查后台运行权限")
            stopSelf()
            return
        }
        handler.postDelayed({ refresh(false) }, 1000)
    }

    @Suppress("DEPRECATION")
    private fun keepAwake(now: Long, lan: Boolean) {
        if (now >= renewAt || cpu?.isHeld != true) {
            val lock = cpu ?: getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "AutoBackup:transfer")
                .apply { setReferenceCounted(false) }
            cpu = lock
            lock.acquire(LEASE)
            renewAt = now + LEASE / 2
        }
        if (lan && wifi == null) {
            wifi = applicationContext.getSystemService(WifiManager::class.java)
                ?.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "AutoBackup:lan")
                ?.apply { setReferenceCounted(false); acquire() }
        } else if (!lan) {
            wifi?.release()
            wifi = null
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        TransferHistory.note(this, "前台传输达到 Android 时间上限")
        stopSelf()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        jobs.keys.forEach { cancel(it) }
        if (cpu?.isHeld == true) cpu?.release()
        if (wifi?.isHeld == true) wifi?.release()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
