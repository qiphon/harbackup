package com.qiphon.autobackup.permissions

import kotlin.math.hypot
import kotlin.math.roundToInt

// Same-device timestamp supplied by the local Rust bridge. An Android UI
// backlog must not turn a timed-out click into a delayed click in another app.
internal fun freshInput(sentAt: Long, now: Long = System.currentTimeMillis()) =
    sentAt > 0 && now >= sentAt && now - sentAt < 1000

/** The local grant has a hard expiry even if the main looper delays the watchdog. */
internal class InputLease {
    private var expires = 0L
    fun start(now: Long) { expires = now + 4000 }
    fun stop() { expires = 0L }
    fun active(now: Long) = now < expires
    fun renew(now: Long): Boolean {
        if (!active(now)) return false
        start(now)
        return true
    }
}

private val privateApps = listOf("permission", "installer", "settings", "systemui", "security",
    "keyguard", "authenticator", "credential", "password", "autofill", "wallet", "bank", "payment")

internal fun acceptsInput(app: String, locked: Boolean, password: Boolean): Boolean {
    if (locked || password || app.isBlank() || app == "android") return false
    return privateApps.none { app.contains(it, ignoreCase = true) }
}

internal data class Pixel(val x: Int, val y: Int)
internal data class Stroke(val points: List<Pixel>, val duration: Long)

internal class RemotePointer(private val width: Int, private val height: Int, private val density: Float) {
    var location = Pixel(width / 2, height / 2)
        private set
    private val path = mutableListOf<Pixel>()
    private var pressed = 0L
    private var dragged = false

    fun point(x: Int, y: Int) = update(Pixel(
        (x / 65535.0 * (width - 1)).roundToInt(), (y / 65535.0 * (height - 1)).roundToInt()
    ))

    private fun offset(dx: Int, dy: Int) = Pixel(
        (location.x + dx).coerceIn(0, width - 1), (location.y + dy).coerceIn(0, height - 1)
    )

    fun move(dx: Int, dy: Int) = update(offset(dx, dy))

    private fun update(next: Pixel) {
        if (next == location) return
        location = next
        if (path.isEmpty()) return
        val start = path.first()
        if (hypot((next.x - start.x).toDouble(), (next.y - start.y).toDouble()) > 12) dragged = true
        if (path.size >= 42) {
            for (i in path.lastIndex downTo 1 step 2) path.removeAt(i)
        }
        path.add(next)
    }

    fun reset() { path.clear() }
    fun down(now: Long) {
        if (path.isNotEmpty()) return
        pressed = now
        dragged = false
        path.add(location)
    }

    fun up(now: Long): Stroke? {
        if (path.isEmpty()) return null
        val held = (now - pressed).coerceIn(1, 3000)
        val gesture = when {
            dragged -> Stroke(path.toList(), held.coerceAtLeast(80))
            else -> Stroke(listOf(path.first()), if (held > 450) held else 40)
        }
        reset()
        return gesture
    }

    fun wheel(dx: Int, dy: Int): Stroke? {
        val target = offset((-60 * density * dx).roundToInt(), (-60 * density * dy).roundToInt())
        return if (target == location) null else Stroke(listOf(location, target), 120)
    }
}

/** Transient snapshot of the focused editor only. Never store it in the session. */
internal data class Field(val text: String, val start: Int, val end: Int) {
    fun insert(value: String): Field {
        val cursor = start + value.length
        return Field(text.replaceRange(start, end, value), cursor, cursor)
    }

    private fun lineStart(i: Int) = text.lastIndexOf('\n', i - 1) + 1
    private fun lineEnd(i: Int) = text.indexOf('\n', i).let { if (it < 0) text.length else it }
    private fun Char.word() = isLetterOrDigit() || this == '_'

    private fun byWord(i: Int, step: Int): Int {
        var position = i
        fun next() = text.getOrNull(if (step < 0) position - 1 else position)
        while (next()?.word() == false) position += step
        while (next()?.word() == true) position += step
        return position
    }

    private fun adjacent(i: Int, direction: Int): Int {
        if (i == 0 && direction < 0 || i == text.length && direction > 0) return i
        return text.offsetByCodePoints(i, direction)
    }

    fun key(code: String, mods: Int, reverse: Boolean = false): Field? {
        val shift = mods and 1 != 0
        val command = mods and 10 != 0
        val alt = mods and 4 != 0
        val cursor = if (reverse) start else end
        val anchor = if (reverse) end else start
        val line = lineStart(cursor)
        val limit = lineEnd(cursor)

        fun select(pos: Int): Field {
            // Never move the cursor between UTF-16 halves on vertical navigation.
            val to = if (text.getOrNull(pos)?.isLowSurrogate() == true) pos - 1 else pos
            return if (shift) Field(text, minOf(to, anchor), maxOf(to, anchor)) else Field(text, to, to)
        }

        fun horizontal(direction: Int): Int = when {
            command -> if (direction < 0) line else limit
            alt -> byWord(cursor, direction)
            else -> adjacent(cursor, direction)
        }

        return when (code) {
            "KeyA" if command -> Field(text, 0, text.length)
            "Backspace", "Delete" -> {
                if (start != end) return insert("")
                val step = if (code == "Delete") 1 else -1
                val to = horizontal(step).takeUnless { it == cursor } ?: adjacent(cursor, step)
                Field(text, minOf(cursor, to), maxOf(cursor, to)).insert("")
            }
            "ArrowLeft" -> select(if (!shift && !command && !alt && start < end) start else horizontal(-1))
            "ArrowRight" -> select(if (!shift && !command && !alt && start < end) end else horizontal(1))
            "ArrowUp" -> select(if (command || line == 0) 0 else minOf(line - 1, lineStart(line - 1) + cursor - line))
            "ArrowDown" -> select(if (command || limit == text.length) text.length else minOf(lineEnd(limit + 1), limit + 1 + cursor - line))
            "Home" -> select(if (command) 0 else line)
            "End" -> select(if (command) text.length else limit)
            else -> if (command || alt) null else character(code, shift)?.let(::insert)
        }
    }

    private fun character(code: String, shift: Boolean): String? {
        val c = code.lastOrNull() ?: return null
        if (code == "Key$c" && c in 'A'..'Z') return if (shift) c.toString() else c.lowercase()
        if (code == "Digit$c" && c in '0'..'9') return if (shift) ")!@#$%^&*("[c - '0'].toString() else c.toString()
        if (code == "Numpad$c" && c in '0'..'9') return c.toString()
        val symbols = when (code) {
            "Minus" -> "-_"
            "Equal" -> "=+"
            "BracketLeft" -> "[{"
            "BracketRight" -> "]}"
            "Backslash" -> "\\|"
            "Semicolon" -> ";:"
            "Quote" -> "'\""
            "Backquote" -> "`~"
            "Comma" -> ",<"
            "Period" -> ".>"
            "Slash" -> "/?"
            "Space" -> return " "
            "Enter", "NumpadEnter" -> return "\n"
            "Tab" -> return "\t"
            "NumpadAdd" -> return "+"
            "NumpadSubtract" -> return "-"
            "NumpadMultiply" -> return "*"
            "NumpadDivide" -> return "/"
            "NumpadDecimal" -> return "."
            else -> return null
        }
        return symbols[if (shift) 1 else 0].toString()
    }
}
