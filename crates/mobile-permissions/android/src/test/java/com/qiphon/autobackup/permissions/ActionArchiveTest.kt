package com.qiphon.autobackup.permissions

import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ActionArchiveTest {
    @get:Rule val directory = TemporaryFolder()
    private val url = "https://nightly.link/qiphon/autobackup/actions/artifacts/17678715232.zip"
    private val release = "https://github.com/qiphon/autobackup/releases/download/v1.2-3/autobackup-android-arm64-debug.apk"
    private val target get() = File(directory.root, "verified.apk")
    private val sample = "sample apk".toByteArray()

    private fun archive(vararg names: String): ByteArray {
        val bytes = ByteArrayOutputStream()
        ZipOutputStream(bytes).use { zip ->
            for (name in names) {
                zip.putNextEntry(ZipEntry(name))
                if (!name.endsWith('/')) zip.write(sample)
                zip.closeEntry()
            }
        }
        return bytes.toByteArray()
    }

    private fun digest(bytes: ByteArray) = MessageDigest.getInstance("SHA-256")
        .digest(bytes).joinToString("") { "%02x".format(it) }

    private fun stage(bytes: ByteArray, source: String = url, size: Long = bytes.size.toLong(),
                      hash: String = digest(bytes)) =
        stageUpdate(bytes.inputStream(), target, source, size, hash)

    @Test fun acceptsOnlyTheExpectedRepositoryAndNumericArtifactId() {
        assertTrue(ActionArchive.accepts(url))
        for (bad in listOf(release, "$url?redirect=1", "$url#fragment", url.replace("https:", "http:"),
            url.replace("qiphon", "other"), url.replace("nightly.link", "nightly.link.example"),
            url.replace("17678715232", "0"), url.replace(".zip", ".apk"))) {
            assertFalse(bad, ActionArchive.accepts(bad))
        }
        // Only Releases participate in mirror selection and APK block reuse.
        assertThrows(IllegalArgumentException::class.java) { UpdateRoutes.candidates(url, "") }
    }

    @Test fun releaseIsAlreadyTheInstallerAndIsNeverUnpacked() {
        val bytes = archive("AndroidManifest.xml", "classes.dex")
        stage(bytes, source = release)
        assertArrayEquals(bytes, target.readBytes())
    }

    @Test fun extractsOneNestedApkAfterVerifyingTheOuterArchive() {
        val bytes = archive("universal/", "universal/debug/app.apk")
        stage(bytes, hash = digest(bytes).uppercase())
        assertArrayEquals(sample, target.readBytes())
        assertEquals(listOf(target), directory.root.listFiles()?.toList())
    }

    @Test fun mismatchedLengthOrHashCannotReplaceAnExistingInstaller() {
        val bytes = archive("app.apk")
        target.writeText("previous")
        assertThrows(IllegalStateException::class.java) { stage(bytes, hash = digest(sample)) }
        for (n in listOf(bytes.size - 1L, bytes.size + 1L)) {
            assertThrows(IllegalStateException::class.java) { stage(bytes, size = n) }
        }
        assertEquals("previous", target.readText())
        assertEquals(listOf(target), directory.root.listFiles()?.toList())
    }

    @Test fun rejectsInvalidArchivesWithoutLeavingOutputOrStagingFiles() {
        target.writeText("previous")
        for (bytes in listOf(sample, archive(), archive("app.aab"), archive("one.apk", "two.apk"),
            archive("app.apk", "other.txt"), archive("folder/"), archive("../app.apk"), archive("/tmp/app.apk"))) {
            assertThrows(Exception::class.java) { stage(bytes) }
            assertEquals("previous", target.readText())
            assertEquals(listOf(target), directory.root.listFiles()?.toList())
        }
    }
}
