package com.qiphon.autobackup.permissions

import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.SystemClock
import androidx.work.ForegroundInfo
import androidx.work.WorkManager
import java.util.UUID
import java.util.concurrent.TimeUnit

internal class AlbumNotification(private val c: Context, id: UUID) {
    private val manager = c.getSystemService(NotificationManager::class.java)
    private val stop = WorkManager.getInstance(c).createCancelPendingIntent(id)
    private val meter = TransferProgress()
    private val noticeId = 4831
    private var last = 0L
    private var bytes = 0L
    private var done = 0
    private var total = 0
    private var attempted = false
    private var foreground = false

    private fun build(): Notification {
        last = SystemClock.elapsedRealtime()
        return transferNotice(c, "AutoBackup · 自动备份")
            .setContentText(meter.text(last, bytes, done.toLong(), total.toLong()))
            .setProgress(total, done, false)
            .addAction(Notification.Action.Builder(null, "停止本次备份", stop).build())
            .build()
    }

    fun start(worker: AlbumWorker, processed: Int, count: Int) {
        done = processed
        total = count
        if (attempted) {
            advance(0)
            return
        }
        attempted = true
        val type = if (Build.VERSION.SDK_INT >= 29) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0
        try {
            worker.setForegroundAsync(ForegroundInfo(noticeId, build(), type)).get(10, TimeUnit.SECONDS)
            foreground = true
        } catch (_: Exception) {
            // On Android 12+ a scheduled run may not promote itself in the background.
            TransferHistory.note(c, "系统限制前台服务，自动备份按普通后台任务分批执行")
        }
    }

    fun advance(delta: Long) {
        bytes += delta
        if (foreground && SystemClock.elapsedRealtime() - last >= 1000) {
            runCatching { manager.notify(noticeId, build()) }
        }
    }
}
