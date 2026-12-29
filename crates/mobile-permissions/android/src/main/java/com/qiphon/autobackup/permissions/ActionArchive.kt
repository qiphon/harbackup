package com.qiphon.autobackup.permissions

import java.io.File
import java.io.InputStream
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.zip.ZipFile

internal object ActionArchive {
    private val artifact = Regex("""https://nightly\.link/qiphon/autobackup/actions/artifacts/[1-9][0-9]*\.zip""")
    fun accepts(url: String) = artifact.matches(url)

    // The caller checks the ZIP against the digest obtained directly from GitHub first.
    fun unpack(archive: File, target: File) {
        val temp = File.createTempFile("apk-", ".tmp", requireNotNull(target.parentFile))
        try {
            ZipFile(archive).use { zip ->
                require(zip.size() in 1..32)
                val apk = zip.entries().asSequence().single { !it.isDirectory }
                require(apk.name.endsWith(".apk") && apk.size in 1L..536870912L)
                require(!apk.name.startsWith("/") && '\\' !in apk.name && ".." !in apk.name.split('/'))
                // Never use archive entry names as filesystem paths.
                zip.getInputStream(apk).use { it.copyExactly(temp, apk.size) }
            }
            check(temp.renameTo(target))
        } finally {
            temp.delete()
        }
    }
}

// Both the range worker and DownloadManager pass through this gate. GitHub
// hashes the outer ZIP for Actions and the APK itself for Releases.
internal fun stageUpdate(input: InputStream, apk: File, url: String, size: Long, expected: String) {
    val hash = MessageDigest.getInstance("SHA-256")
    val temp = File.createTempFile("update-", ".tmp", requireNotNull(apk.parentFile))
    try {
        DigestInputStream(input, hash).copyExactly(temp, size)
        check(hash.digest().joinToString("") { "%02x".format(it) }.equals(expected, ignoreCase = true))
        if (ActionArchive.accepts(url)) ActionArchive.unpack(temp, apk)
        else check(temp.renameTo(apk))
    } finally {
        temp.delete()
    }
}

private fun InputStream.copyExactly(file: File, expected: Long) {
    file.outputStream().use { output ->
        val buffer = ByteArray(128 * 1024)
        var count = 0L
        while (true) {
            val n = read(buffer)
            if (n < 0) break
            count += n
            check(count <= expected)
            output.write(buffer, 0, n)
        }
        check(count == expected)
    }
}
