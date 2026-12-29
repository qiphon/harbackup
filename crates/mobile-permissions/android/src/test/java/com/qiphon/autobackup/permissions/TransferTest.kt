package com.qiphon.autobackup.permissions

import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Looper
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
class TransferTest {
    class FakeService : TransferService() {
        val transfers = mutableMapOf<Long, LongArray>()
        override fun progress(id: Long) = transfers[id]
        override fun cancel(id: Long) { transfers.remove(id) }
    }

    @Test fun simultaneousLanAndBackupStopIndependentlyAndReleaseWakeLock() {
        val service = Robolectric.buildService(FakeService::class.java).create().get()
        val notifications = service.getSystemService(NotificationManager::class.java)
        fun start(id: Long, kind: String) {
            service.transfers[id] = longArrayOf(0, 0, if (kind == "manual") 2L else 0L)
            service.onStartCommand(Intent().putExtra("id", id).putExtra("kind", kind), 0, id.toInt())
        }
        start(42, "manual")
        start(43, "nearby")
        val lock = org.robolectric.shadows.ShadowPowerManager.getLatestWakeLock()
        assertTrue(lock.isHeld)
        val notification = notifications.activeNotifications.single().notification
        assertEquals(listOf("停止手动备份", "停止局域网共享"), notification.actions.map { it.title })
        service.onStartCommand(shadowOf(notification.actions.first().actionIntent).savedIntent, 0, 44)
        assertEquals(setOf(43L), service.transfers.keys)
        assertTrue(lock.isHeld)
        service.transfers.clear()
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        assertTrue(shadowOf(service).isStoppedBySelf)
        service.onDestroy()
        assertFalse(lock.isHeld)
    }

    @Test fun foregroundTimeoutReleasesLockAndRecordsReason() {
        val service = Robolectric.buildService(FakeService::class.java).create().get()
        service.transfers[51] = longArrayOf(0, 0, 3)
        service.onStartCommand(Intent().putExtra("id", 51L).putExtra("kind", "manual"), 0, 1)
        val lock = org.robolectric.shadows.ShadowPowerManager.getLatestWakeLock()
        service.transfers[51] = longArrayOf(4096, 1, 3)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(2))
        val notice = service.getSystemService(NotificationManager::class.java).activeNotifications.single()
        assertTrue(notice.notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT)?.contains("1/3") == true)
        service.onTimeout(1, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        assertTrue(shadowOf(service).isStoppedBySelf)
        assertTrue(TransferHistory.summary(service).contains("时间上限"))
        service.onDestroy()
        assertFalse(lock.isHeld)
        assertTrue(service.transfers.isEmpty())
    }

    @Test fun queueResumesOnlyUnfinishedFilesAndInvalidatesOtherScopes() {
        val c = RuntimeEnvironment.getApplication()
        lateinit var preserved: AlbumQueue.Item
        AlbumQueue(c, "A").use { queue ->
            queue.scan("A") { add ->
                repeat(137) { add(Uri.parse("content://media/$it"), "$it.jpg", "v1") }
            }
            assertEquals(137, queue.total())
            assertEquals(128, queue.batch().size)
            val items = queue.batch()
            preserved = items[1]
            preserved.checkpoint.writeText("partial")
            queue.complete(items[0], true, uploaded = 1)
        }
        AlbumQueue(c, "A").use { queue ->
            assertEquals(136, queue.remaining())
            assertEquals(1 to 0, queue.totals())
            assertEquals(preserved, queue.batch().first())
            assertEquals("partial", preserved.checkpoint.readText())
            queue.complete(preserved, false)
            assertNotEquals(preserved, queue.batch().first())
        }
        AlbumQueue(c, "B").use { queue ->
            assertNull(queue.total())
            assertEquals(0, queue.remaining())
            assertFalse(preserved.checkpoint.exists())
            assertThrows(IllegalStateException::class.java) {
                queue.scan("B") { add ->
                    add(Uri.parse("content://docs/1"), "a", "v1")
                    error("interrupted")
                }
            }
            assertEquals(0, queue.remaining())
            assertNull(queue.total())
        }
    }

    @Test fun nestedDestinationPreservesActiveBackupScopesAndInvalidatesOldCheckpoints() {
        val c = RuntimeEnvironment.getApplication()
        val p = c.getSharedPreferences("album-sync", 0)
        val folder = "autobackup/aaa/家庭 照片"
        assertFalse(AlbumWorker.changeDestination(c, folder))
        assertFalse(p.contains("generation"))
        for (mode in listOf("off", "images", "both")) {
            p.edit().putString("tree", "content://local/tree/abc").putString("mode", mode)
                .putString("folder", "autobackup").putString("generation", "old").commit()
            assertTrue(AlbumWorker.changeDestination(c, folder))
            val generation = p.getString("generation", null)
            assertNotEquals("old", generation)
            assertEquals(folder, p.getString("folder", null))
            assertEquals("content://local/tree/abc", p.getString("tree", null))
            assertEquals(mode, p.getString("mode", null))
            assertFalse(AlbumWorker.changeDestination(c, folder))
            assertEquals(generation, p.getString("generation", null))
        }
    }

    @Test fun batchesAndSpeedAreBounded() {
        assertFalse(batchFull(31, 1000))
        assertTrue(batchFull(32, 1000))
        assertTrue(batchFull(1, 420_000))
        val meter = TransferProgress()
        assertTrue(meter.text(1000, 0, 0, 2).contains("0/2"))
        assertTrue(meter.text(3000, 1024, 1, 2).contains("512 B/s"))
        assertTrue(meter.text(4000, 1024, 2, 2).contains("0 B/s"))
    }
}
