package com.qiphon.autobackup.permissions

import android.content.Context
import com.google.android.gms.auth.blockstore.Blockstore
import com.google.android.gms.auth.blockstore.DeleteBytesRequest
import com.google.android.gms.auth.blockstore.RetrieveBytesRequest
import com.google.android.gms.auth.blockstore.StoreBytesData
import com.google.android.gms.tasks.Tasks
import java.io.File
import java.util.concurrent.TimeUnit
import org.json.JSONObject

// Run only on the serial credentials executor. Block Store checks package and signer.
internal class BaiduKeyRecovery(private val context: Context) {
    private val local = BaiduAuthStore(context)
    private val client by lazy { Blockstore.getClient(context) }
    private val key = "autobackup.baidu.app.v1"
    private val forgotten = File(context.noBackupFilesDir, "baidu-forgotten")
    private var initialized = false
    @Volatile var status = "empty"
        private set

    private fun keys(source: JSONObject): JSONObject {
        val id = source.getString("client_id")
        val secret = source.getString("client_secret")
        require(id.isNotBlank() && secret.isNotBlank())
        return JSONObject().put("client_id", id).put("client_secret", secret)
    }

    private fun synchronize(value: String?) {
        initialized = true
        status = try {
            if (value == null) {
                val request = DeleteBytesRequest.Builder().setKeys(listOf(key)).build()
                Tasks.await(client.deleteBytes(request), 3, TimeUnit.SECONDS)
                "empty"
            } else {
                val bytes = keys(JSONObject(value).getJSONObject("app")).toString().toByteArray()
                val request = StoreBytesData.Builder().setKey(key).setBytes(bytes)
                    .setShouldBackupToCloud(false).build()
                check(Tasks.await(client.storeBytes(request), 3, TimeUnit.SECONDS) == bytes.size)
                "saved"
            }
        } catch (_: Exception) {
            if (value == null) "clear_failed" else "unavailable"
        }
    }

    fun read(): String? {
        val value = local.read()
        if (initialized) return value
        if (value != null || forgotten.exists()) {
            synchronize(value)
            return value
        }
        initialized = true
        return try {
            val request = RetrieveBytesRequest.Builder().setKeys(listOf(key)).build()
            val result = Tasks.await(client.retrieveBytes(request), 3, TimeUnit.SECONDS)
            val bytes = result.blockstoreDataMap[key]?.bytes ?: return null
            val app = keys(JSONObject(bytes.toString(Charsets.UTF_8)))
                .put("redirect_uri", "http://127.0.0.1:8787/oauth/callback").put("directory", false)
            val record = JSONObject().put("app", app).put("expires_at", 0)
                .put("tokens", JSONObject.NULL).toString()
            local.write(record)
            status = "restored"
            record
        } catch (_: Exception) {
            status = "unavailable"
            null
        }
    }

    fun write(value: String?) {
        if (value == null) forgotten.createNewFile()
        synchronized(BaiduAuthStore::class.java) { local.write(value) }
        if (value != null) forgotten.delete()
        synchronize(value)
    }
}
