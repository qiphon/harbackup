package com.qiphon.autobackup.permissions

import android.app.Activity
import android.app.Dialog
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.webkit.WebView
import android.widget.*
import androidx.activity.result.ActivityResultRegistryOwner
import app.tauri.annotation.InvokeArg
import com.google.zxing.client.android.Intents
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions

@InvokeArg
class BookmarkArgs {
    var category: String = ""
    lateinit var action: String
    lateinit var address: String
    lateinit var title: String
    lateinit var imported: String
}

internal data class Bookmark(val url: String, val title: String, val category: String)

internal object Bookmarks {
    fun json(items: List<Bookmark>) = org.json.JSONArray().apply {
        for (item in items) put(org.json.JSONObject().put("url", item.url).put("title", item.title).put("category", item.category))
    }

    fun edit(host: Activity, action: String = "list", address: String = "", title: String = "",
             imported: String = "[]", category: String = ""): List<Bookmark> {
        val prefs = host.getSharedPreferences("browser", 0)
        val list = org.json.JSONArray(prefs.getString("items", null) ?: prefs.getString("urls", "[]") ?: "[]")
        val items = linkedMapOf<String, Bookmark>()
        fun add(url: String, name: String, group: String) {
            val uri = Uri.parse(url)
            if (uri.scheme in listOf("https","http") && !uri.host.isNullOrBlank() && uri.userInfo == null && url !in items) {
                items[url] = Bookmark(url, name.trim().take(120), group.trim().take(32))
            }
        }
        if (action == "add") add(address, title, category)
        for (i in 0 until list.length()) {
            val obj = list.optJSONObject(i)
            val url = obj?.getString("url") ?: list.getString(i)
            if (action == "remove" && address == url) continue
            val name = if (action == "rename" && address == url) title else obj?.optString("title").orEmpty()
            val group = if (action == "rename" && address == url) category else obj?.optString("category").orEmpty()
            if (action == "add" && address == url) items.remove(url)
            add(url, name, group)
        }
        if (action == "merge") {
            val extra = org.json.JSONArray(imported)
            for (i in 0 until extra.length()) {
                val obj = extra.getJSONObject(i)
                add(obj.getString("url"), obj.getString("title"), obj.optString("category"))
            }
        }
        val result = items.values.toList()
        if (action != "list") prefs.edit().putString("items", json(result).toString()).remove("urls").apply()
        return result
    }
}

@InvokeArg
class ProgressArgs {
    lateinit var badge: String
    lateinit var summary: String
    lateinit var notice: String
}

internal class BrowserMenu(private val host: Activity, private val web: WebView, private val browser: Dialog,
                           private val args: BrowserArgs, private val television: Boolean) {
    private val green = Color.parseColor("#105442")
    private fun dp(n: Int) = (n * host.resources.displayMetrics.density).toInt()
    private fun tile(color: Int, radius: Int) = GradientDrawable().apply {
        setColor(color)
        cornerRadius = dp(radius).toFloat()
    }
    private val status = TextView(host).apply {
        setTextColor(green)
        textSize = 14f
        setPadding(0, dp(14), 0, dp(12))
        text = "文件会保存到下载目录"
    }
    private var panel: Dialog? = null
    private lateinit var button: Button

    private var pausedForTools = false
    private var confirming = false

    fun navigate(url: String, initial: Boolean = false) {
        val name = directDownloadName(url)
        if (name == null) web.loadUrl(url) else confirmDownload(url, name, initial)
    }

    fun confirmDownload(url: String, name: String, initial: Boolean = false) {
        if (confirming) return
        confirming = true
        android.app.AlertDialog.Builder(host)
            .setTitle("下载文件")
            .setMessage("${Uri.parse(url).host}\n$name")
            .setNegativeButton("取消", null)
            .setPositiveButton("下载") { _, _ ->
                enqueue(url, web.settings.userAgentString, name)
            }
            .setOnDismissListener {
                confirming = false
                if (initial) browser.dismiss()
            }
            .show()
    }

    fun enqueue(url: String, agent: String?, name: String) {
        args.downloads.send(app.tauri.plugin.JSObject().apply {
            put("url", url)
            put("user_agent", args.userAgent ?: agent)
            put("cookie", web.browserCookies(url))
            put("name", name)
        })
        android.widget.Toast.makeText(host, "已加入应用下载列表", android.widget.Toast.LENGTH_SHORT).show()
    }

    fun resumeIfPossible(next: BrowserArgs): Boolean {
        if (!pausedForTools) return false
        if (!next.resume || args.userAgent != next.userAgent || args.desktopViewport != next.desktopViewport) {
            browser.dismiss()
            return false
        }
        pausedForTools = false
        style(next)
        browser.show()
        web.onResume()
        return true
    }
    private fun style(options: BrowserArgs) {
        val diameter = dp(options.dotSize.coerceIn(44, 88))
        val tint = Color.parseColor(options.dotColor)
        button.background = tile(tint, 48)
        button.setTextColor(if (Color.red(tint)*299 + Color.green(tint)*587 + Color.blue(tint)*114 > 145000) Color.BLACK else Color.WHITE)
        button.layoutParams = FrameLayout.LayoutParams(diameter, diameter)
        button.post {
            val parent = button.parent as? FrameLayout ?: return@post
            button.x = button.x.coerceIn(0f, (parent.width - diameter).coerceAtLeast(0).toFloat())
            button.y = button.y.coerceIn(0f, (parent.height - diameter).coerceAtLeast(0).toFloat())
        }
    }
    fun attach(control: Button) {
        button = control
        control.apply {
            text = "•••"
            contentDescription = "浏览器操作"
            textSize = 17f

            setPadding(0, 0, 0, 0)
            style(args)
            elevation = dp(7).toFloat()
            setOnClickListener { show() }
        }
        if (television) enableRemote()
    }

    private fun menuKey(code: Int) = code == KeyEvent.KEYCODE_SETTINGS || code == KeyEvent.KEYCODE_MENU

    private fun enableRemote() {
        // Focus starts in the page. Offer the dot when the D-pad reaches the right edge.
        button.isFocusable = false
        button.setOnFocusChangeListener { view, focused ->
            view.scaleX = if (focused) 1.2f else 1f
            view.scaleY = view.scaleX
            (view.background as? GradientDrawable)?.setStroke(if (focused) dp(4) else 0, Color.rgb(25, 130, 255))
        }
        browser.setOnKeyListener { _, code, event ->
            if (!button.isShown || panel != null || confirming || event.isCtrlPressed || event.isAltPressed ||
                event.isShiftPressed || event.isMetaPressed) return@setOnKeyListener false
            if (menuKey(code)) {
                if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) show()
                return@setOnKeyListener true
            }
            val key = when (code) {
                KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
                KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
                KeyEvent.KEYCODE_DPAD_LEFT -> "ArrowLeft"
                KeyEvent.KEYCODE_DPAD_RIGHT -> "ArrowRight"
                KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER,
                KeyEvent.KEYCODE_NUMPAD_ENTER, KeyEvent.KEYCODE_BUTTON_A -> "Enter"
                else -> return@setOnKeyListener false
            }
            if (event.action == KeyEvent.ACTION_DOWN && (key != "Enter" || event.repeatCount == 0)) {
                if (button.hasFocus()) {
                    if (key == "Enter") show() else {
                        button.isFocusable = false
                        web.requestFocus()
                    }
                    return@setOnKeyListener true
                }
                web.requestFocus()
                val down = KeyEvent(event)
                web.evaluateJavascript("${args.remoteNavigation}('$key')") { handled ->
                    if (handled == "\"menu\"" && button.isShown && panel == null) {
                        button.isFocusableInTouchMode = true
                        button.requestFocus()
                    } else if (handled != "true" && web.isShown && panel == null) {
                        // Keep native text editing, media controls and page scrolling available.
                        web.dispatchKeyEvent(down)
                        web.dispatchKeyEvent(KeyEvent.changeAction(down, KeyEvent.ACTION_UP))
                    }
                }
            }
            true
        }
    }

    private fun View.remoteFocus() {
        if (!television) return
        isFocusable = true
        setOnFocusChangeListener { view, focused ->
            view.foreground = if (focused) tile(Color.TRANSPARENT, 14).apply {
                setStroke(dp(4), Color.rgb(25, 130, 255))
            } else null
        }
    }

    private val scanner = (host as? ActivityResultRegistryOwner)?.activityResultRegistry
        ?.register("browser-qr-" + java.util.UUID.randomUUID(), ScanContract()) { result ->
            if (!browser.isShowing || result.contents == null) return@register
            val url = browserQrAddress(result.contents)
            if (url == null) {
                Toast.makeText(host, "二维码中没有有效的 HTTP 或 HTTPS 网址", Toast.LENGTH_LONG).show()
            } else {
                navigate(url)
            }
        }

    private fun scan() {
        if (scanner == null || !host.packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_CAMERA_ANY)) {
            Toast.makeText(host, "此设备没有可用的相机", Toast.LENGTH_SHORT).show()
            return
        }
        val options = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setBeepEnabled(false).setOrientationLocked(false)
            .setPrompt("将网址二维码放入框内，按返回键取消")
            .addExtra(Intents.Scan.MISSING_CAMERA_PERMISSION_DIALOG_MESSAGE, "扫码需要相机权限，请在应用设置中允许访问相机。")
        try {
            scanner.launch(options)
        } catch (_: RuntimeException) {
            Toast.makeText(host, "无法启动相机，请检查权限后重试", Toast.LENGTH_LONG).show()
        }
    }

    private var loading = false
    private var summary = ""
    fun setLoading(active: Boolean) {
        if (loading == active) return
        loading = active
        button.foreground = if (active) LoadingRing(button) else null
        describe()
    }
    private fun describe() {
        button.contentDescription = listOf("浏览器操作", if (loading) "网页加载中" else "", summary)
            .filter { it.isNotEmpty() }.joinToString(" · ")
    }

    fun close() {
        setLoading(false)
        scanner?.unregister()
        panel?.dismiss()
    }

    fun update(data: ProgressArgs) {
        button.text = data.badge.ifEmpty { "•••" }
        button.textSize = if (data.badge.isEmpty()) 17f else 13f
        summary = data.summary
        describe()
        status.text = listOf(data.summary, data.notice).filter { it.isNotEmpty() }.joinToString("\n")
        if (data.notice.isNotEmpty()) Toast.makeText(host, data.notice, Toast.LENGTH_SHORT).show()
    }

    private fun show() {
        if (panel != null) return
        val sheet = Dialog(host, android.R.style.Theme_Material_Light_Dialog_NoActionBar)
        panel = sheet
        val body = LinearLayout(host).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(24))
            background = tile(Color.WHITE, 24)
        }
        body.addView(TextView(host).apply {
            text = "浏览器操作"
            textSize = 20f
            setTextColor(green)
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setPadding(0, 0, 0, dp(16))
        })
        val address = EditText(host).apply {
            setSingleLine(true)
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
            setText(web.url.orEmpty())
            setSelectAllOnFocus(true)
            remoteFocus()
            hint = "输入网址"
            textSize = 16f
            setTextColor(Color.BLACK)
            background = tile(Color.parseColor("#EFF5F2"), 14)
            setPadding(dp(12), 0, dp(12), 0)
        }
        fun go() {
            val raw = address.text.toString().trim()
            val url = if ("://" in raw) raw else "https://$raw"
            val uri = Uri.parse(url).normalizeScheme()
            val domain = uri.host.orEmpty().lowercase().trimEnd('.')
            if (uri.scheme !in listOf("https", "http") || domain.isBlank() || uri.userInfo != null ||
                url.any { it.isWhitespace() || it == '\\' } ||
                domain in listOf("tauri.localhost", "ipc.localhost", "asset.localhost") ||
                (domain in listOf("localhost", "127.0.0.1", "[::1]") && uri.port == 1420)) {
                address.error = "请输入有效的 HTTP 或 HTTPS 网址"
                return
            }
            navigate(uri.toString())
            sheet.dismiss()
        }
        address.setOnEditorActionListener { _, action, _ ->
            if (action == EditorInfo.IME_ACTION_GO) { go(); true } else false
        }
        fun action(title: String, primary: Boolean = false, run: () -> Unit) = Button(host).apply {
            text = title
            textSize = 15f
            setTextColor(if (primary) Color.WHITE else green)
            background = tile(if (primary) green else Color.parseColor("#E5F2ED"), 14)
            setPadding(0, 0, 0, 0)
            setOnClickListener { run() }
            remoteFocus()
        }
        body.addView(LinearLayout(host).apply {
            addView(address, LinearLayout.LayoutParams(0, dp(50), 1f))
            addView(action("前往", true) { go() }, LinearLayout.LayoutParams(dp(68), dp(50)).apply { leftMargin = dp(8) })
        })
        val video = action("视频全屏") {
            sheet.dismiss()
            web.evaluateJavascript("window.__autoBackupVideo && (window.__autoBackupVideo.exit() || window.__autoBackupVideo.enter())") { ok ->
                if (ok != "true" && browser.isShowing) Toast.makeText(host, "未找到可全屏的视频", Toast.LENGTH_SHORT).show()
            }
        }.apply { visibility = View.GONE }
        body.addView(video, LinearLayout.LayoutParams(-1, dp(48)).apply { topMargin = dp(8) })
        body.addView(action("扫一扫") { sheet.dismiss(); scan() },
            LinearLayout.LayoutParams(-1, dp(48)).apply { topMargin = dp(8) })
        body.addView(status)
        body.addView(LinearLayout(host).apply {
            fun item(name: String, enabled: Boolean = true, click: () -> Unit) {
                val btn = action(name) { sheet.dismiss(); click() }
                btn.isEnabled = enabled
                if (!enabled) btn.alpha = .45f
                addView(btn, LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginEnd = dp(5) })
            }
            item("后退", web.canGoBack()) { web.goBack() }
            item("前进", web.canGoForward()) { web.goForward() }
            item("刷新") { web.reload() }
            item("收起") {}
        })
        val current = web.url.orEmpty()
        val night = (host.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
            android.content.res.Configuration.UI_MODE_NIGHT_YES
        val dialogTheme = if (night) android.R.style.Theme_Material_Dialog_Alert
            else android.R.style.Theme_Material_Light_Dialog_Alert
        val titleColor = if (night) Color.parseColor("#EDF7F2") else green
        val detailColor = if (night) Color.parseColor("#B0C5BD") else Color.DKGRAY
        val accent = if (night) Color.parseColor("#92E5C2") else green
        val badge = if (night) Color.parseColor("#20483D") else Color.parseColor("#DEF3E6")
        fun confirmRemoval(url: String, label: String, done: () -> Unit) {
            android.app.AlertDialog.Builder(host, dialogTheme)
                .setTitle("删除书签？").setMessage(label)
                .setNegativeButton("取消", null)
                .setPositiveButton("删除") { _, _ ->
                    Bookmarks.edit(host, "remove", url)
                    done()
                }.show()
        }
        fun nameDialog(url: String, initial: String, adding: Boolean) {
            val input = EditText(host).apply {
                setText(initial)
                setSelectAllOnFocus(true)
            remoteFocus()
                setSingleLine(true)
                filters = arrayOf(android.text.InputFilter.LengthFilter(120))
                hint = "书签名称"
                setTextColor(titleColor)
                setHintTextColor(detailColor)
                backgroundTintList = android.content.res.ColorStateList.valueOf(accent)
            }
            val savedItems = Bookmarks.edit(host)
            val group = AutoCompleteTextView(host).apply {
                hint = "自定义分类（留空为未分类）"
                setSingleLine(true)
                filters = arrayOf(android.text.InputFilter.LengthFilter(32))
                setTextColor(titleColor)
                setHintTextColor(detailColor)
                val names = savedItems.map { it.category }.filter { it.isNotBlank() }.distinct()
                setAdapter(ArrayAdapter(host, android.R.layout.simple_dropdown_item_1line, names))
                setText(savedItems.find { it.url == url }?.category.orEmpty(), false)
                setOnClickListener { showDropDown() }
            }
            val builder = android.app.AlertDialog.Builder(host, dialogTheme)
                .setTitle(if (adding) "添加书签" else "编辑书签")
                .setMessage(Uri.parse(url).host)
                .setView(LinearLayout(host).apply {
                    setPadding(dp(20), dp(8), dp(20), 0)
                    orientation = LinearLayout.VERTICAL
                    addView(input, LinearLayout.LayoutParams(-1, -2))
                    addView(group, LinearLayout.LayoutParams(-1, -2))
                })
                .setNegativeButton("取消", null)
                .setPositiveButton("保存") { _, _ ->
                    val title = input.text.toString().trim().ifBlank { initial }
                    val items = Bookmarks.edit(host, if (adding) "add" else "rename", url, title, category = group.text.toString())
                    sheet.dismiss()
                    Toast.makeText(host, if (items.any { it.url == url }) "书签已保存" else "此页面无法收藏", Toast.LENGTH_SHORT).show()
                }
            if (!adding) builder.setNeutralButton("删除书签") { _, _ ->
                confirmRemoval(url, initial) { sheet.dismiss() }
            }
            builder.show()
        }
        fun showBookmarks() {
            val items = Bookmarks.edit(host)
            val list = LinearLayout(host).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dp(16), dp(8), dp(16), dp(8))
            }
            val dialog = android.app.AlertDialog.Builder(host, dialogTheme).setTitle("我的书签  ·  " + items.size)
                .setView(ScrollView(host).apply { addView(list) }).setNegativeButton("关闭", null).create()
            if (items.isEmpty()) list.addView(TextView(host).apply {
                setTextColor(detailColor)
                text = "暂无书签，在菜单中选择「收藏当前页」即可添加。"
                setPadding(dp(8), dp(16), dp(8), dp(16))
            })
            for ((category, entries) in items.groupBy { it.category }) {
                list.addView(TextView(host).apply {
                    text = category.ifBlank { "未分类" } + " · " + entries.size
                    setTextColor(detailColor)
                    setPadding(dp(4), dp(12), 0, dp(4))
                })
                for (item in entries) {
                    val domain = Uri.parse(item.url).host ?: item.url
                    val name = item.title.ifBlank { domain }
                    val row = LinearLayout(host).apply {
                        remoteFocus()
                        gravity = Gravity.CENTER_VERTICAL
                        setPadding(dp(4), dp(10), dp(4), dp(10))
                        setOnClickListener {
                            dialog.dismiss()
                            address.setText(item.url)
                            go()
                        }
                    }
                    row.addView(TextView(host).apply {
                        text = domain.removePrefix("www.").take(1).uppercase()
                        gravity = Gravity.CENTER
                        setTextColor(accent)
                        textSize = 18f
                        background = tile(badge, 14)
                    }, LinearLayout.LayoutParams(dp(40), dp(40)))
                    row.addView(LinearLayout(host).apply {
                        orientation = LinearLayout.VERTICAL
                        setPadding(dp(12), 0, dp(4), 0)
                        addView(TextView(host).apply {
                            text = name
                            textSize = 16f
                            setTypeface(typeface, android.graphics.Typeface.BOLD)
                            setTextColor(titleColor)
                            maxLines = 2
                            ellipsize = android.text.TextUtils.TruncateAt.END
                        })
                        addView(TextView(host).apply {
                            text = domain
                            textSize = 12f
                            setTextColor(detailColor)
                            maxLines = 1
                            ellipsize = android.text.TextUtils.TruncateAt.END
                        })
                    }, LinearLayout.LayoutParams(0, -2, 1f))
                    row.addView(action("编辑") {
                        dialog.dismiss()
                        nameDialog(item.url, name, false)
                    }.apply {
                        setTextColor(accent)
                        background = tile(badge, 14)
                    }, LinearLayout.LayoutParams(dp(52), dp(44)))
                    row.addView(action("删除") {
                        confirmRemoval(item.url, name) {
                            dialog.dismiss()
                            showBookmarks()
                        }
                    }.apply { background = tile(Color.TRANSPARENT, 14); setTextColor(if (night) Color.rgb(255, 150, 150) else Color.rgb(180, 35, 35)) },
                        LinearLayout.LayoutParams(dp(60), dp(44)))
                    list.addView(row)
                }
            }
            dialog.show()
        }
        body.addView(LinearLayout(host).apply {
            val saved = Bookmarks.edit(host).find { it.url == current }
            addView(action(if (saved != null) "编辑书签" else "收藏当前页") {
                val title = saved?.title?.takeIf { it.isNotBlank() } ?: web.title?.takeIf { it.isNotBlank() }
                    ?: Uri.parse(current).host ?: current
                nameDialog(current, title, saved == null)
            }, LinearLayout.LayoutParams(0, dp(48), 1f).apply { marginEnd = dp(6) })
            addView(action("我的书签") { showBookmarks() }, LinearLayout.LayoutParams(0, dp(48), 1f))
        }, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
        body.addView(action("全部功能与设置") {
            sheet.dismiss()
            args.downloads.send(app.tauri.plugin.JSObject().apply {
                put("tools", "open")
                put("url", web.url?.takeIf { it.startsWith("https://") || it.startsWith("http://") } ?: args.url)
            })
            pausedForTools = true
            web.onPause()
            browser.hide()
        }, LinearLayout.LayoutParams(-1, dp(50)).apply { topMargin = dp(8) })
        body.addView(action("退出浏览器", true) { sheet.dismiss(); browser.dismiss() },
            LinearLayout.LayoutParams(-1, dp(50)).apply { topMargin = dp(12) })
        sheet.setContentView(ScrollView(host).apply { addView(body) })
        if (television) sheet.setOnKeyListener { _, code, event ->
            if (!menuKey(code)) return@setOnKeyListener false
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) sheet.dismiss()
            true
        }
        sheet.setOnDismissListener {
            body.removeView(status)
            panel = null
            if (television && browser.isShowing) {
                button.isFocusable = false
                web.requestFocus()
            }
        }
        sheet.setCanceledOnTouchOutside(true)
        sheet.window?.apply {
            setGravity(Gravity.BOTTOM)
            setBackgroundDrawableResource(android.R.color.transparent)
            setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE or
                android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN)
        }
        sheet.show()
        sheet.window?.setLayout(-1, -2)
        web.evaluateJavascript("window.__autoBackupVideo && window.__autoBackupVideo.state()") { state ->
            if (panel === sheet && sheet.isShowing && state in listOf("\"video\"", "\"fullscreen\"")) {
                if (state == "\"fullscreen\"") video.text = "退出全屏"
                video.visibility = View.VISIBLE
                if (television && address.hasFocus()) video.requestFocus()
            }
        }
    }
}

// Draw over the existing button, leaving both its touch target and download badge intact.
private class LoadingRing(private val control: Button) : android.graphics.drawable.Drawable() {
    private val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        style = android.graphics.Paint.Style.STROKE
        strokeCap = android.graphics.Paint.Cap.ROUND
    }
    override fun draw(canvas: android.graphics.Canvas) {
        val pad = bounds.width() * .075f
        paint.strokeWidth = pad * .6f
        paint.color = control.currentTextColor
        canvas.drawArc(pad, pad, bounds.width() - pad, bounds.height() - pad,
            (android.os.SystemClock.uptimeMillis() % 900) * .4f, 245f, false, paint)
        control.postInvalidateOnAnimation()
    }
    override fun setAlpha(alpha: Int) { paint.alpha = alpha }
    override fun setColorFilter(filter: android.graphics.ColorFilter?) { paint.colorFilter = filter }
    @Deprecated("Deprecated in Android")
    override fun getOpacity() = android.graphics.PixelFormat.TRANSLUCENT
}
