package com.qiphon.autobackup.permissions

import org.junit.Assert.*
import org.junit.Test

/** TwinDesk Android Input.kt and Pointer.kt scenarios translated to the paired LAN controls. */
class RemoteInputTest {
    private val pointer = RemotePointer(401, 801, 2f)

    @Test fun staleBridgeCommandsCannotStartOrExtendControl() {
        assertTrue(freshInput(1000L, 1000L))
        assertTrue(freshInput(1000L, 1999L))
        assertFalse(freshInput(1000L, 2000L))
        assertFalse(freshInput(1000L, 999L))
        assertFalse(freshInput(0L, 500L))
    }

    @Test fun normalizedAndRelativeCoordinatesStayOnScreen() {
        pointer.point(65535, 0)
        assertEquals(Pixel(400, 0), pointer.location)
        pointer.move(-120, 20)
        assertEquals(Pixel(280, 20), pointer.location)
        pointer.move(-8192, 8192)
        assertEquals(Pixel(0, 800), pointer.location)
    }

    @Test fun leftButtonDistinguishesClickAndHoldDespiteSmallMovement() {
        assertNull(pointer.up(1))
        pointer.down(10)
        pointer.move(2, 5)
        assertEquals(Stroke(listOf(Pixel(200, 400)), 40), pointer.up(200))
        pointer.down(500)
        assertEquals(650L, pointer.up(1150)?.duration)
        pointer.down(2000)
        assertEquals(3000L, pointer.up(15000)?.duration)
    }

    @Test fun dragFollowsThePathEvenWhenItReturnsToItsStartingPoint() {
        pointer.down(0)
        pointer.move(15, 0)
        pointer.move(-15, 0)
        assertEquals(Stroke(listOf(Pixel(200, 400), Pixel(215, 400), Pixel(200, 400)), 80), pointer.up(60))
        pointer.down(100)
        repeat(10000) { pointer.move(1, 1) }
        val result = requireNotNull(pointer.up(1000))
        assertTrue(result.points.size <= 42)
        assertEquals(Pixel(400, 800), result.points.last())
        assertEquals(900L, result.duration)
    }

    @Test fun resetCancelsPendingDragsAndStrayReleases() {
        pointer.down(0)
        pointer.point(100, 100)
        pointer.reset()
        assertNull(pointer.up(250))
    }

    @Test fun wheelSwipesInTheOppositeDirectionWithoutMovingThePointer() {
        assertEquals(Stroke(listOf(Pixel(200, 400), Pixel(80, 640)), 120), pointer.wheel(1, -2))
        assertEquals(Pixel(200, 400), pointer.location)
        assertNull(pointer.wheel(0, 0))
        assertEquals(Pixel(400, 0), pointer.wheel(-100, 100)?.points?.last())
    }

    @Test fun selectionReplacementUnicodeDeletionAndKeyModifiers() {
        val field = Field("ab😀c", 2, 4)
        assertEquals(Field("ab字c", 3, 3), field.insert("字"))
        assertEquals(Field("abc", 2, 2), field.key("Delete", 0))
        assertEquals(Field("abc", 2, 2), field.copy(start = 4).key("Backspace", 0))
        assertEquals(Field("abAc", 3, 3), field.key("KeyA", 1))
        assertEquals(Field("ab!c", 3, 3), field.key("Digit1", 1))
        assertEquals(field.copy(start = 0, end = 5), field.key("KeyA", 8))
        assertNull(field.key("KeyZ", 2))
    }

    @Test fun arrowsRespectWordLineAndSelectionBoundaries() {
        val line = Field("abc def\ngh", 7, 7)
        assertEquals(line.copy(start = 4, end = 4), line.key("ArrowLeft", 4))
        assertEquals(line.copy(start = 0, end = 7), line.key("ArrowLeft", 3))
        assertEquals(line.copy(start = 10, end = 10), line.key("ArrowDown", 0))
        assertEquals(line.copy(start = 0, end = 0), line.key("Home", 0))
        assertEquals(Field("abc \ngh", 4, 4), line.key("Backspace", 4))
    }

    @Test fun shiftLeftUsesTheMovingEndAndNeverSplitsAnEmoji() {
        val full = Field("a😀b", 4, 4)
        val first = requireNotNull(full.key("ArrowLeft", 1))
        assertEquals(Field("a😀b", 3, 4), first)
        val second = requireNotNull(first.key("ArrowLeft", 1, reverse = true))
        assertEquals(Field("a😀b", 1, 4), second)
        assertEquals(first, second.key("ArrowRight", 1, reverse = true))
    }

    @Test fun leaseRequiresLocalStartAndCannotReviveAfterTimeoutOrStop() {
        val lease = InputLease()
        assertFalse(lease.renew(0))
        lease.start(100)
        assertTrue(lease.renew(3000))
        assertFalse(lease.renew(7000))
        assertFalse(lease.renew(7001))
        lease.start(8000)
        lease.stop()
        assertFalse(lease.renew(8100))
    }

    @Test fun rejectsUnknownOrSensitiveTargets() {
        assertTrue(acceptsInput("org.example.notes", locked = false, password = false))
        assertFalse(acceptsInput("org.example.notes", locked = true, password = false))
        assertFalse(acceptsInput("org.example.notes", locked = false, password = true))
        for (app in listOf("", "android", "com.android.systemui", "com.google.android.permissioncontroller",
            "com.android.settings", "com.android.packageinstaller", "com.example.bank", "org.example.passwordmanager")) {
            assertFalse(app, acceptsInput(app, locked = false, password = false))
        }
    }
}
