package com.qiphon.autobackup.permissions

import java.io.File
import java.nio.file.Files
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

// Run on the JVM alongside ActionArchive.kt. An optional CI ZIP exercises real packaging.
fun main(args: Array<String>) {
    val url = "https://nightly.link/qiphon/autobackup/actions/artifacts/17678715232.zip"
    check(ActionArchive.accepts(url))
    check(!ActionArchive.accepts(url.replace("qiphon", "other")))
    check(!ActionArchive.accepts("$url?redirect=1"))
    val dir = Files.createTempDirectory("artifact-test").toFile()
    try {
        val archive = File(dir, "build.zip")
        val target = File(dir, "verified.apk")
        fun pack(vararg names: String) {
            ZipOutputStream(archive.outputStream()).use { zip ->
                for (name in names) {
                    zip.putNextEntry(ZipEntry(name))
                    zip.write("sample".toByteArray())
                    zip.closeEntry()
                }
            }
        }
        pack("universal/debug/app.apk")
        ActionArchive.unpack(archive, target)
        check(target.readText() == "sample")
        for (names in listOf(listOf("app.aab"), listOf("first.apk", "second.apk"), emptyList())) {
            pack(*names.toTypedArray())
            check(runCatching { ActionArchive.unpack(archive, target) }.isFailure)
            check(target.readText() == "sample" && dir.listFiles()?.size == 2)
        }
        args.firstOrNull()?.let {
            ActionArchive.unpack(File(it), target)
            check(target.inputStream().use { input -> input.read() == 80 && input.read() == 75 })
            println("APK bytes: " + target.length())
        }
    } finally {
        dir.deleteRecursively()
    }
}
