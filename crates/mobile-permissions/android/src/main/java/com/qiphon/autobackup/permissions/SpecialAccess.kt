package com.qiphon.autobackup.permissions

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.PowerManager
import android.provider.Settings
import org.json.JSONObject

internal class SpecialAccess(private val host: Activity) {
    private val app = Uri.fromParts("package", host.packageName, null)
    private val batteryExempt get() =
        host.getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(host.packageName) == true

    fun status(result: JSONObject) {
        result.put("battery", batteryExempt)
        result.put("overlay", Settings.canDrawOverlays(host))
        if (Build.VERSION.SDK_INT >= 30) result.put("allFiles", Environment.isExternalStorageManager())
    }

    // Only open a system screen in direct response to the corresponding button.
    fun open(action: String): Boolean {
        val targets = when (action) {
            "battery" -> listOfNotNull(
                if (batteryExempt) null else Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, app),
                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            )
            "overlay" -> listOf(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, app),
                Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION))
            "allFiles" -> if (Build.VERSION.SDK_INT >= 30) listOf(
                Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, app),
                Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
            ) else return false
            else -> return false
        }
        for (target in targets) {
            try {
                host.startActivity(target)
                return true
            } catch (_: ActivityNotFoundException) {
                continue
            } catch (_: SecurityException) {
                continue
            }
        }
        return false
    }
}
