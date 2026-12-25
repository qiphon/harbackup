package com.qiphon.autobackup.permissions

import java.io.File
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
                // Never use archive entry names as filesystem paths.
                zip.getInputStream(apk).use { input ->
                    temp.outputStream().use { out ->
                        val buf = ByteArray(131072)
                        var size = 0L
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            size += n
                            check(size <= apk.size)
                            out.write(buf, 0, n)
                        }
                        check(size == apk.size)
                    }
                }
            }
            check(temp.renameTo(target))
        } finally {
            temp.delete()
        }
    }
}
