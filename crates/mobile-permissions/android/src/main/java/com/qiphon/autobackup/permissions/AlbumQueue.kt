package com.qiphon.autobackup.permissions

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import java.io.Closeable
import java.io.File
import java.util.UUID

/** A scan is published atomically. A killed worker leaves its current row and
 * upload ID intact. A different account, folder or scope invalidates the scan. */
internal class AlbumQueue(c: Context, generation: String) : Closeable {
    companion object {
        private fun folder(c: Context) = File(c.noBackupFilesDir, "album-queue")
        // Called only after the worker has closed its private database.
        fun discard(c: Context) { folder(c).deleteRecursively() }
    }
    private val root = folder(c).apply { mkdirs() }
    private val db = SQLiteDatabase.openOrCreateDatabase(File(root, "queue.db"), null)
    data class Item(val id: Long, val uri: Uri, val name: String, val version: String,
                    val remote: String, val checkpoint: File)

    init {
        db.execSQL("CREATE TABLE IF NOT EXISTS scan (generation TEXT, total INTEGER, uploaded INTEGER, skipped INTEGER)")
        db.execSQL("CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY, uri TEXT, name TEXT, version TEXT, remote TEXT, failures INTEGER DEFAULT 0)")
        db.execSQL("CREATE INDEX IF NOT EXISTS next_batch ON pending(failures,id)")
        val current = db.rawQuery("SELECT generation FROM scan", null).use { if (it.moveToFirst()) it.getString(0) else null }
        if (current != generation) clear()
    }

    fun clear() {
        db.execSQL("DELETE FROM scan")
        db.execSQL("DELETE FROM pending")
        root.listFiles()?.filter { it.name.endsWith(".upload") || it.name.endsWith(".tmp") }?.forEach { it.delete() }
    }

    fun staging() = File(root, "current.tmp")
    fun totals() = db.rawQuery("SELECT uploaded,skipped FROM scan", null).use {
        check(it.moveToFirst())
        it.getInt(0) to it.getInt(1)
    }
    fun total() = db.rawQuery("SELECT total FROM scan", null).use { if (it.moveToFirst()) it.getInt(0) else null }
    fun remaining() = db.rawQuery("SELECT COUNT(*) FROM pending", null).use { it.moveToFirst(); it.getInt(0) }

    fun scan(generation: String, produce: ((Uri, String, String) -> Unit) -> Unit) {
        db.beginTransaction()
        try {
            var total = 0
            db.compileStatement("INSERT INTO pending(uri,name,version,remote) VALUES(?,?,?,?)").use { stmt ->
                produce { uri, name, version ->
                    stmt.bindString(1, uri.toString())
                    stmt.bindString(2, name)
                    stmt.bindString(3, version)
                    stmt.bindString(4, UUID.randomUUID().toString())
                    stmt.executeInsert()
                    total++
                }
            }
            db.execSQL("INSERT INTO scan VALUES(?,?,0,0)", arrayOf<Any>(generation, total))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun batch(): List<Item> = db.rawQuery(
        "SELECT id,uri,name,version,remote FROM pending ORDER BY failures,id LIMIT 128", null
    ).use { rows ->
        buildList {
            while (rows.moveToNext()) {
                val remote = rows.getString(4)
                add(Item(rows.getLong(0), Uri.parse(rows.getString(1)), rows.getString(2),
                    rows.getString(3), remote, File(root, "$remote.upload")))
            }
        }
    }

    fun complete(item: Item, success: Boolean, uploaded: Int = 0, skipped: Int = 0) {
        db.beginTransaction()
        try {
            if (success) {
                db.delete("pending", "id=?", arrayOf(item.id.toString()))
            } else {
                db.execSQL("UPDATE pending SET failures=failures+1 WHERE id=?", arrayOf(item.id))
            }
            db.execSQL("UPDATE scan SET uploaded=uploaded+?, skipped=skipped+?", arrayOf(uploaded, skipped))
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
        if (success) item.checkpoint.delete()
    }

    override fun close() = db.close()
}
