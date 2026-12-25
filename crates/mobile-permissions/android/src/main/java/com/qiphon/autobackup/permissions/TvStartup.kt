package com.qiphon.autobackup.permissions

import android.app.Activity
import android.app.role.RoleManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.provider.Settings

internal object TvStartup {
    data class State(val tv: Boolean, val boot: Boolean = false, val home: Boolean = false,
                     val selected: Boolean = false, val unsupported: Boolean = false)

    fun isTv(context: Context): Boolean {
        val mode = context.resources.configuration.uiMode and Configuration.UI_MODE_TYPE_MASK
        return mode == Configuration.UI_MODE_TYPE_TELEVISION ||
            context.packageManager.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
    }

    private fun home(context: Context) = ComponentName(context, context.packageName + ".TvHome")
    private fun boot(context: Context) = ComponentName(context, TvBootReceiver::class.java)

    private fun enabled(context: Context, component: ComponentName) =
        context.packageManager.getComponentEnabledSetting(component) == PackageManager.COMPONENT_ENABLED_STATE_ENABLED

    private fun selected(context: Context): Boolean {
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
        return context.packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY)
            ?.activityInfo?.packageName == context.packageName
    }

    // The package manager persists both switches locally, separately for preview and release.
    fun update(host: Activity, action: String): State {
        if (!isTv(host)) return State(false)
        fun set(component: ComponentName, on: Boolean) {
            val value = if (on) PackageManager.COMPONENT_ENABLED_STATE_ENABLED
                        else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
            host.packageManager.setComponentEnabledSetting(component, value, PackageManager.DONT_KILL_APP)
        }
        var unsupported = false
        when (action) {
            "bootOn", "bootOff" -> set(boot(host), action == "bootOn")
            "choose" -> {
                if (!enabled(host, home(host))) set(home(host), true)
                unsupported = !chooseHome(host)
            }
            "remove" -> {
                // Keep the current launcher usable until a replacement has been selected.
                if (selected(host)) unsupported = !open(host, Intent(Settings.ACTION_HOME_SETTINGS))
                else set(home(host), false)
            }
            "settings" -> unsupported = !open(host, Intent(Settings.ACTION_SETTINGS))
            "status" -> Unit
            else -> error("Unknown TV setting")
        }
        return State(true, enabled(host, boot(host)), enabled(host, home(host)), selected(host), unsupported)
    }

    private fun open(host: Activity, intent: Intent) = try {
        host.startActivity(intent)
        true
    } catch (_: RuntimeException) { false }

    private fun chooseHome(host: Activity): Boolean {
        if (Build.VERSION.SDK_INT >= 29 && !selected(host)) {
            try {
                val roles = host.getSystemService(RoleManager::class.java)
                if (roles != null && roles.isRoleAvailable(RoleManager.ROLE_HOME) &&
                    open(host, roles.createRequestRoleIntent(RoleManager.ROLE_HOME))) return true
            } catch (_: RuntimeException) { /* Some TV builds only expose Home settings. */ }
        }
        return open(host, Intent(Settings.ACTION_HOME_SETTINGS))
    }

    fun shouldLaunch(context: Context) =
        isTv(context) && enabled(context, boot(context)) && !selected(context)
}

class TvBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        try {
            if (!TvStartup.shouldLaunch(context)) return
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
            context.startActivity(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: RuntimeException) {
            android.util.Log.w("AutoBackup", "TV boot launch unavailable")
        }
    }
}
