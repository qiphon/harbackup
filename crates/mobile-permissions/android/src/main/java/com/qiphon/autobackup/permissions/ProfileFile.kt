package com.qiphon.autobackup.permissions

import android.content.Context
import android.net.Uri
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.JSObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject

@InvokeArg
class ProfileArgs {
    lateinit var action: String
    lateinit var password: String
    lateinit var folder: String
    var includeLogin = false
    var historyId: String? = null
    var settings: String? = null
}

internal object ProfileFile {
    private val magic = "ABPROFILE1".toByteArray()
    private const val limit = 256 * 1024

    private fun crypt(mode: Int, password: String, salt: ByteArray, nonce: ByteArray, body: ByteArray): ByteArray {
        require(password.length >= 10)
        val spec = PBEKeySpec(password.toCharArray(), salt, 600000, 256)
        val key = try {
            SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        } finally { spec.clearPassword() }
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
            cipher.updateAAD(magic)
            return cipher.doFinal(body)
        } finally { key.fill(0) }
    }

    fun encrypt(password: String, body: ByteArray): ByteArray {
        val random = SecureRandom()
        val salt = ByteArray(16).also { random.nextBytes(it) }
        val nonce = ByteArray(12).also { random.nextBytes(it) }
        val bytes = magic + salt + nonce + crypt(Cipher.ENCRYPT_MODE, password, salt, nonce, body)
        require(bytes.size <= limit)
        return bytes
    }

    fun decrypt(password: String, bytes: ByteArray): ByteArray {
        val start = magic.size
        require(bytes.size in (start + 44)..limit && bytes.copyOf(start).contentEquals(magic))
        return crypt(Cipher.DECRYPT_MODE, password, bytes.copyOfRange(start, start + 16),
            bytes.copyOfRange(start + 16, start + 28), bytes.copyOfRange(start + 28, bytes.size))
    }

    private fun directory(c: Context) = File(c.noBackupFilesDir, "profile-history")
    private val idPattern = Regex("[0-9]{13}")

    fun history(c: Context): List<String> = directory(c).list().orEmpty()
        .filter { idPattern.matches(it) }.sortedDescending()

    private fun remember(c: Context, bytes: ByteArray): Boolean = runCatching {
        val dir = directory(c)
        dir.mkdirs()
        val temp = File.createTempFile("profile", ".tmp", dir)
        try {
            temp.writeBytes(bytes)
            check(temp.renameTo(File(dir, System.currentTimeMillis().toString())))
        } finally { temp.delete() }
        history(c).drop(10).forEach { File(dir, it).delete() }
        true
    }.getOrDefault(false)

    fun transfer(c: Context, uri: Uri?, args: ProfileArgs): JSObject {
        val resolver = c.contentResolver
        val result = JSObject()
        if (args.action == "export") {
            require(uri != null && uri.scheme == "content")
            val record = JSONObject(checkNotNull(BaiduAuthStore(c).read()))
            if (!args.includeLogin) record.put("tokens", JSONObject.NULL).put("expires_at", 0)
            val settings = JSONObject(requireNotNull(args.settings))
            val mode = c.getSharedPreferences("album-sync", Context.MODE_PRIVATE).getString("mode", "off")
            settings.put("mode", mode)
            val payload = JSONObject().put("folder", args.folder).put("record", record)
                .put("settings", settings).put("version", 2)
            val data = encrypt(args.password, payload.toString().toByteArray())
            checkNotNull(resolver.openOutputStream(uri, "wt")).use { it.write(data) }
            result.put("remembered", remember(c, data))
            result.put("folder", args.folder)
        } else {
            val input = if (args.action == "history") {
                val id = requireNotNull(args.historyId)
                require(idPattern.matches(id))
                File(directory(c), id).inputStream()
            } else {
                require(uri != null && uri.scheme == "content")
                checkNotNull(resolver.openInputStream(uri))
            }
            val bytes = ByteArrayOutputStream()
            input.use {
                val block = ByteArray(8192)
                while (true) {
                    val count = it.read(block)
                    if (count < 0) break
                    require(bytes.size() + count <= limit)
                    bytes.write(block, 0, count)
                }
            }
            val encrypted = bytes.toByteArray()
            val payload = JSONObject(decrypt(args.password, encrypted).toString(Charsets.UTF_8))
            require(payload.optInt("version", 1) in 1..2)
            result.put("folder", payload.getString("folder"))
            result.put("record", payload.getJSONObject("record").toString())
            payload.optJSONObject("settings")?.let { result.put("settings", it.toString()) }
        }
        result.put("done", true)
        return result
    }
}
