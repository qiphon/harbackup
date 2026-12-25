package com.qiphon.autobackup.permissions

import android.content.Context
import app.tauri.plugin.JSObject
import org.json.JSONArray
import org.json.JSONObject

// Serialize edits and refresh-token rotation across the plugin and WorkManager.
// Only labels and IDs cross back to the webview.
internal object CloudTargets {
    private fun vault(c: Context) = BaiduAuthStore(c, "cloud-targets-v1")
    private fun read(c: Context) = JSONObject(vault(c).read() ?: "{}")

    @Synchronized fun pauseAll(c: Context) {
        val all = read(c)
        if (all.length() == 0) return
        all.keys().forEach { all.getJSONObject(it).put("enabled", false) }
        vault(c).write(all.toString())
    }

    @Synchronized fun status(c: Context, id: String, text: String) {
        val all = read(c)
        val target = all.optJSONObject(id) ?: return
        if (target.optString("status") == text) return
        target.put("status", text)
        vault(c).write(all.toString())
    }

    @Synchronized fun active(c: Context): List<JSONObject> {
        val all = read(c)
        return all.keys().asSequence().map { all.getJSONObject(it) }
            .filter { it.getBoolean("enabled") }.toList()
    }

    @Synchronized fun current(c: Context, id: String): Boolean =
        read(c).optJSONObject(id)?.optBoolean("enabled") == true

    @Synchronized fun rotate(c: Context, id: String, secret: String) {
        val all = read(c)
        val entry = all.optJSONObject(id) ?: return
        entry.put("secret", secret)
        vault(c).write(all.toString())
    }

    @Synchronized fun manage(c: Context, request: JSONObject): JSObject {
        val all = read(c)
        val id = request.optString("id")
        when (request.getString("action")) {
            "add" -> {
                require(id.isNotBlank() && !all.has(id))
                all.put(id, request.put("enabled", true))
            }
            "remove" -> all.remove(id)
            "toggle" -> all.getJSONObject(id).put("enabled", request.getBoolean("enabled"))
            "list" -> Unit
            else -> error("invalid command")
        }
        if (request.getString("action") != "list") vault(c).write(if (all.length()==0) null else all.toString())
        val items = JSONArray()
        all.keys().forEach { key ->
            val entry = all.getJSONObject(key)
            items.put(JSONObject().put("id",key).put("label",entry.getString("label"))
                .put("provider",entry.getString("provider")).put("directory",entry.getString("directory"))
                .put("enabled",entry.getBoolean("enabled")).put("status",entry.optString("status")))
        }
        return JSObject().apply { put("items",items) }
    }
}
