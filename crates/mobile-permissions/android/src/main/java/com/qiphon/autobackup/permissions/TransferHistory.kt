package com.qiphon.autobackup.permissions

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.text.format.DateFormat
import androidx.work.WorkInfo

// Store only times and reasons, never source URIs, account names or OS descriptions.
internal object TransferHistory {
    private fun prefs(c: Context) = c.getSharedPreferences("transfer-events", Context.MODE_PRIVATE)
    private fun time(ms: Long) = DateFormat.format("MM-dd HH:mm", ms)

    fun note(c: Context, reason: String) {
        prefs(c).edit().putString("last", "${time(System.currentTimeMillis())} $reason").apply()
    }

    fun stopped(c: Context, code: Int) {
        val reason = when (code) {
            WorkInfo.STOP_REASON_TIMEOUT -> "执行超时"
            WorkInfo.STOP_REASON_QUOTA -> "后台额度用尽"
            WorkInfo.STOP_REASON_DEVICE_STATE -> "设备省电限制"
            WorkInfo.STOP_REASON_CONSTRAINT_CONNECTIVITY -> "网络条件变化"
            WorkInfo.STOP_REASON_CANCELLED_BY_APP -> "任务取消或配置更新"
            WorkInfo.STOP_REASON_BACKGROUND_RESTRICTION -> "系统限制后台运行"
            else -> "系统停止任务（$code）"
        }
        note(c, "自动备份中断 · $reason")
    }

    fun summary(c: Context): String {
        val last = prefs(c).getString("last", null)
        val exit = if (Build.VERSION.SDK_INT < 30) null else runCatching {
            val entry = c.getSystemService(ActivityManager::class.java)
                .getHistoricalProcessExitReasons(c.packageName, 0, 8)
                .firstOrNull { it.processName == c.packageName } ?: return@runCatching null
            val reason = when (entry.reason) {
                ApplicationExitInfo.REASON_LOW_MEMORY -> "内存不足"
                ApplicationExitInfo.REASON_USER_REQUESTED, ApplicationExitInfo.REASON_USER_STOPPED -> "用户或系统设置停止"
                ApplicationExitInfo.REASON_CRASH, ApplicationExitInfo.REASON_CRASH_NATIVE -> "应用崩溃"
                ApplicationExitInfo.REASON_ANR -> "应用无响应"
                ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "资源占用过高"
                ApplicationExitInfo.REASON_PERMISSION_CHANGE -> "权限变更"
                ApplicationExitInfo.REASON_SIGNALED -> "系统信号 ${entry.status}"
                else -> "系统原因码 ${entry.reason}"
            }
            "${time(entry.timestamp)} 上次进程退出 · $reason"
        }.getOrNull()
        return listOfNotNull(last, exit).joinToString("。")
    }
}
