package com.qiphon.autobackup.permissions

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.KeyguardManager
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.text.InputType
import android.view.Gravity
import android.view.WindowManager
import android.view.WindowManager.LayoutParams
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo as Node
import android.view.accessibility.AccessibilityWindowInfo
import android.widget.Button
import android.widget.ImageView
import org.json.JSONArray
import org.json.JSONObject

/** Enabled by Android settings; inert until the owner grants one peer control in the app. */
class RemoteInputService : AccessibilityService() {
    companion object {
        var connected: RemoteInputService? = null
            private set
    }

    private val main = Handler(Looper.getMainLooper())
    private val lease = InputLease()
    private val windowsManager by lazy { requireNotNull(getSystemService(WindowManager::class.java)) }
    private var stopButton: Button? = null
    private var arrow: ImageView? = null
    private lateinit var pointer: RemotePointer
    private var reversedSelection = false
    private var modifiers = 0
    private var strokeInProgress: GestureDescription? = null
    private val queue = ArrayDeque<Pair<Int, Stroke>>()

    private fun locked() = getSystemService(KeyguardManager::class.java)?.isKeyguardLocked != false ||
        getSystemService(PowerManager::class.java)?.isInteractive != true

    override fun onServiceConnected() { connected = this }
    override fun onInterrupt() = stop()

    private fun disconnect() {
        stop()
        if (connected === this) connected = null
    }

    override fun onDestroy() {
        disconnect()
        super.onDestroy()
    }

    override fun onUnbind(intent: Intent?): Boolean {
        disconnect()
        return super.onUnbind(intent)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        stop()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (stopButton == null || event == null) return
        if (!acceptsInput(event.packageName?.toString().orEmpty(), locked(), event.isPassword)) {
            stop()
        } else {
            reversedSelection = false
            if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) reset()
        }
    }

    private val expire = Runnable { stop() }

    private fun scheduleExpiry() {
        main.removeCallbacks(expire)
        main.postDelayed(expire, 4000)
    }

    fun start(): Boolean {
        if (locked() || stopButton != null) return false
        val metrics = resources.displayMetrics
        pointer = RemotePointer(metrics.widthPixels, metrics.heightPixels, metrics.density)
        val button = Button(this).apply {
            setText(R.string.autobackup_input_stop)
            setTextColor(0xffffffff.toInt())
            setBackgroundColor(0xffa31928.toInt())
            setOnClickListener { stop() }
        }
        val flags = LayoutParams.FLAG_NOT_FOCUSABLE
        windowsManager.addView(button, LayoutParams(
            LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT, LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            flags, PixelFormat.TRANSLUCENT
        ).apply { gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL })
        stopButton = button
        val image = ImageView(this).apply { setImageResource(R.drawable.autobackup_pointer) }
        val size = (metrics.density * 24).toInt()
        windowsManager.addView(image, LayoutParams(
            size, size, LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            flags or LayoutParams.FLAG_NOT_TOUCHABLE or LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                LayoutParams.FLAG_LAYOUT_NO_LIMITS, PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.LEFT or Gravity.TOP
            x = pointer.location.x
            y = pointer.location.y
        })
        arrow = image
        lease.start(SystemClock.elapsedRealtime())
        scheduleExpiry()
        return true
    }

    private fun reset() {
        modifiers = 0
        reversedSelection = false
        queue.clear()
        if (::pointer.isInitialized) pointer.reset()
    }

    fun stop() {
        lease.stop()
        strokeInProgress = null
        main.removeCallbacksAndMessages(null)
        reset()
        listOfNotNull(arrow, stopButton).forEach { runCatching { windowsManager.removeViewImmediate(it) } }
        arrow = null
        stopButton = null
    }

    // Never inspect a field's contents before checking the current foreground window.
    private fun Node.protected(): Boolean {
        if (isPassword || (Build.VERSION.SDK_INT >= 34 && isAccessibilityDataSensitive)) return true
        val type = inputType and (InputType.TYPE_MASK_CLASS or InputType.TYPE_MASK_VARIATION)
        return type == (InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD) ||
            type == (InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD) ||
            type == (InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD) ||
            type == (InputType.TYPE_CLASS_NUMBER or InputType.TYPE_NUMBER_VARIATION_PASSWORD)
    }

    private fun target(): Node? {
        if (!lease.active(SystemClock.elapsedRealtime()) || locked() || stopButton?.isShown != true) return null
        val root = rootInActiveWindow ?: return null
        val window = root.window ?: return null
        if (!window.isActive || !window.isFocused || window.type != AccessibilityWindowInfo.TYPE_APPLICATION) return null
        if (!acceptsInput(root.packageName?.toString().orEmpty(), false, root.protected())) return null
        val field = root.findFocus(Node.FOCUS_INPUT)
        if (field != null && (field.protected() || field.packageName != root.packageName)) return null
        return field ?: root
    }

    fun receive(batch: JSONArray, sentAt: Long): Boolean {
        if (!freshInput(sentAt) || batch.length() > 64 || locked() || stopButton?.isAttachedToWindow != true ||
            !lease.renew(SystemClock.elapsedRealtime())) {
            stop()
            return false
        }
        scheduleExpiry()
        for (index in 0 until batch.length()) {
            if (!freshInput(sentAt)) { stop(); return false }
            val event = batch.getJSONObject(index)
            when (event.getString("type")) {
                "reset" -> reset()
                "point" -> pointer.point(event.getInt("x"), event.getInt("y"))
                "move" -> pointer.move(event.getInt("dx"), event.getInt("dy"))
                else -> {
                    val focus = target()
                    if (focus == null) {
                        stop()
                        return false
                    }
                    applyEvent(event, focus)
                }
            }
        }
        val view = arrow ?: return false
        val params = view.layoutParams as LayoutParams
        val location = pointer.location
        if (params.x != location.x || params.y != location.y) {
            params.x = location.x
            params.y = location.y
            windowsManager.updateViewLayout(view, params)
        }
        return true
    }

    private fun applyEvent(event: JSONObject, focus: Node) {
        when (event.getString("type")) {
            "button" -> {
                val down = event.getBoolean("down")
                when (event.getInt("button")) {
                    0 -> if (down) pointer.down(SystemClock.elapsedRealtime()) else gesture(focus.windowId, pointer.up(SystemClock.elapsedRealtime()))
                    1 -> if (down) system("home")
                    2, 3 -> if (down) system("back")
                    4 -> if (down) system("recents")
                }
            }
            "scroll" -> gesture(focus.windowId, pointer.wheel(event.getInt("dx"), event.getInt("dy")))
            "key" -> {
                val code = event.getString("code")
                val down = event.getBoolean("down")
                val bit = when (code.removeSuffix("Left").removeSuffix("Right")) {
                    "Shift" -> 1
                    "Control" -> 2
                    "Alt" -> 4
                    "Meta" -> 8
                    else -> 0
                }
                modifiers = if (down) modifiers or bit else modifiers and bit.inv()
                if (down && bit == 0) {
                    if (code == "Escape" || code == "BrowserBack") system("back")
                    else edit(focus, code, event.optInt("mods", modifiers))
                }
            }
            "text" -> edit(focus, "", 0, event.getString("text"))
            "action" -> system(event.getString("name"))
        }
    }

    // Android cancels a running gesture when another one is dispatched.
    // Serialize adjacent taps and discard pending touches on reset or window change.
    private fun gesture(windowId: Int, stroke: Stroke?) {
        if (stroke == null) return
        check(queue.size < 16)
        queue.addLast(windowId to stroke)
        dispatchNext()
    }

    private fun dispatchNext() {
        if (strokeInProgress != null || queue.isEmpty()) return
        val (id, stroke) = queue.removeFirst()
        val window = target()?.window
        if (window == null || window.id != id) {
            reset()
            return
        }
        val bounds = Rect().also(window::getBoundsInScreen)
        val first = stroke.points.first()
        if (!bounds.contains(first.x, first.y)) {
            reset()
            return
        }
        val path = Path().apply { moveTo(first.x.toFloat(), first.y.toFloat()) }
        for (point in stroke.points.drop(1)) {
            val x = point.x.coerceIn(bounds.left, bounds.right - 1)
            val y = point.y.coerceIn(bounds.top, bounds.bottom - 1)
            path.lineTo(x.toFloat(), y.toFloat())
        }
        val touch = GestureDescription.StrokeDescription(path, 0, stroke.duration)
        val gesture = GestureDescription.Builder().addStroke(touch).build()
        strokeInProgress = gesture
        val callback = object : GestureResultCallback() {
            override fun onCompleted(description: GestureDescription) {
                if (strokeInProgress !== gesture) return
                strokeInProgress = null
                try { dispatchNext() } catch (_: Exception) { stop() }
            }
            override fun onCancelled(description: GestureDescription) {
                if (strokeInProgress !== gesture) return
                strokeInProgress = null
                reset()
            }
        }
        check(dispatchGesture(gesture, callback, main))
    }

    private fun system(action: String) {
        when (action) {
            "home" -> performGlobalAction(GLOBAL_ACTION_HOME)
            "back" -> performGlobalAction(GLOBAL_ACTION_BACK)
            "recents" -> performGlobalAction(GLOBAL_ACTION_RECENTS)
            "notifications" -> performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS)
            "quickSettings" -> performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS)
            "prevApp" -> if (performGlobalAction(GLOBAL_ACTION_RECENTS)) {
                main.postDelayed({
                    if (!locked() && lease.active(SystemClock.elapsedRealtime())) performGlobalAction(GLOBAL_ACTION_RECENTS)
                }, 250)
            }
        }
    }

    private fun edit(node: Node, code: String, mods: Int, text: String? = null) {
        if (!node.isEditable || !node.isFocused || !node.isEnabled || !node.isVisibleToUser) return
        if (mods and 10 != 0) {
            when (code) {
                "KeyX" -> { node.performAction(Node.ACTION_CUT); return }
                "KeyC" -> { node.performAction(Node.ACTION_COPY); return }
                "KeyV" -> { node.performAction(Node.ACTION_PASTE); return }
            }
        }
        if (code == "Enter" || code == "NumpadEnter") {
            if (Build.VERSION.SDK_INT >= 30 && node.performAction(android.R.id.accessibilityActionImeEnter)) return
            if (!node.isMultiLine) return
        }
        val value = if (Build.VERSION.SDK_INT >= 26 && node.isShowingHintText) "" else node.text?.toString().orEmpty()
        val a = node.textSelectionStart.takeIf { it in 0..value.length } ?: value.length
        val b = node.textSelectionEnd.takeIf { it in 0..value.length } ?: value.length
        val field = Field(value, minOf(a, b), maxOf(a, b))
        val next = if (text != null) field.insert(text) else field.key(code, mods, reversedSelection) ?: return
        if (next.text != value && !node.performAction(Node.ACTION_SET_TEXT, Bundle().apply {
            putCharSequence(Node.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, next.text)
        })) return
        reversedSelection = next.start != next.end && next.end == if (reversedSelection) field.end else field.start
        node.performAction(Node.ACTION_SET_SELECTION, Bundle().apply {
            putInt(Node.ACTION_ARGUMENT_SELECTION_START_INT, next.start)
            putInt(Node.ACTION_ARGUMENT_SELECTION_END_INT, next.end)
        })
    }
}
