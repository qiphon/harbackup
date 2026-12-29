package com.qiphon.autobackup.permissions

import android.Manifest.permission
import android.app.Activity
import android.app.ActivityManager
import android.app.Dialog
import android.content.ContentValues
import android.os.Environment
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import app.tauri.plugin.Channel
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.provider.Settings
import android.content.ContentUris
import android.provider.DocumentsContract
import android.provider.MediaStore
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import org.json.JSONArray
import java.io.File
import java.util.concurrent.Executors
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

private const val LAN_PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"

@InvokeArg
class TvStartupArgs { var action: String = "status" }

@InvokeArg
class ScreenOptions { var edge: Int = 1440 }

@InvokeArg
class DriveVideoArgs {
    lateinit var url: String
    var position: Int = 0
}

@InvokeArg
class AuthorizationPageArgs {
    lateinit var url: String
}

@InvokeArg
class LanDocumentArgs {
    var id: String = ""
    var images: Boolean = false
}

@InvokeArg
class BackupSelectionArgs {
    var append: Boolean = false
    lateinit var mode: String
}

@InvokeArg
class BackupSourceArgs {
    var job: Long = 0
    var selection: String? = null
    var index: Int = -1
}

@InvokeArg
class BackupSaveArgs {
    lateinit var path: String
    lateinit var name: String
}

@InvokeArg
class BaiduAuthArgs {
    var value: String? = null
}

@InvokeArg
class LanCopyArgs {
    lateinit var text: String
}

@InvokeArg
class BrowserArgs {
    var dotColor: String = "#105442"
    var dotSize: Int = 58
    var resume: Boolean = false
    var desktopViewport: String? = null
    var githubArtifacts: String? = null
    lateinit var videoDefaults: String
    lateinit var remoteNavigation: String
    var userAgent: String? = null
    lateinit var url: String
    lateinit var downloads: Channel
}

@TauriPlugin(permissions = [
    Permission(alias = "notifications", strings = [permission.POST_NOTIFICATIONS]),
    Permission(alias = "lan", strings = [LAN_PERMISSION]),
    Permission(alias = "legacy", strings = [permission.READ_EXTERNAL_STORAGE]),
    Permission(alias = "media", strings = [permission.READ_MEDIA_IMAGES, permission.READ_MEDIA_VIDEO]),
    Permission(alias = "selection", strings = [permission.READ_MEDIA_VISUAL_USER_SELECTED])
])
class PermissionsPlugin(private val host: Activity) : Plugin(host) {

    private var driveVideo: DriveVideoDialog? = null

    private fun isTelevision(): Boolean = TvStartup.isTv(host)

    @Command
    fun tvStartup(invoke: Invoke) {
        val action = invoke.parseArgs(TvStartupArgs::class.java).action
        host.runOnUiThread {
            try {
                val state = TvStartup.update(host, action)
                invoke.resolve(JSObject().apply {
                    put("tv", state.tv)
                    put("boot", state.boot)
                    put("home", state.home)
                    put("selected", state.selected)
                    put("unsupported", state.unsupported)
                })
            } catch (_: RuntimeException) {
                invoke.reject("无法修改电视启动设置")
            }
        }
    }

    @Command
    fun televisionMode(invoke: Invoke) {
        invoke.resolve(JSObject().apply { put("tv", isTelevision()) })
    }

    @Command
    fun copyLanText(invoke: Invoke) {
        val text = invoke.parseArgs(LanCopyArgs::class.java).text
        host.runOnUiThread {
            try {
                val clipboard = host.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
                clipboard.setPrimaryClip(android.content.ClipData.newPlainText("AutoBackup", text))
                invoke.resolve(JSObject())
            } catch (_: RuntimeException) {
                invoke.reject("系统剪贴板不可用")
            }
        }
    }

    @Command
    fun playDriveVideo(invoke: Invoke) {
        val args = invoke.parseArgs(DriveVideoArgs::class.java)
        host.runOnUiThread {
            try {
                check(!host.isFinishing && !host.isDestroyed && driveVideo == null)
                val dialog = DriveVideoDialog(host, args.url, args.position)
                dialog.setOnDismissListener {
                    driveVideo = null
                    invoke.resolve(JSObject().apply { put("error", dialog.failure) })
                }
                dialog.show()
                driveVideo = dialog
            } catch (_: Exception) {
                invoke.reject("无法启动系统播放器")
            }
        }
    }

    override fun onStop() {
        driveVideo?.dismiss()
        super.onStop()
    }

    private fun inputResult(invoke: Invoke, request: () -> Boolean) {
        host.runOnUiThread {
            val ok = try { request() } catch (_: Exception) {
                RemoteInputService.connected?.stop()
                false
            }
            invoke.resolve(JSObject().apply { put("ok", ok) })
        }
    }

    @Command
    fun inputSettings(invoke: Invoke) = inputResult(invoke) {
        RemoteInputService.connected?.stop()
        host.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        true
    }

    @Command
    fun inputStart(invoke: Invoke) = inputResult(invoke) {
        freshInput(invoke.getArgs().optLong("sentAt")) && host.hasWindowFocus() &&
            RemoteInputService.connected?.start() == true
    }

    @Command
    fun inputEvents(invoke: Invoke) = inputResult(invoke) {
        val args = invoke.getArgs()
        RemoteInputService.connected?.receive(args.getJSONArray("events"), args.optLong("sentAt")) == true
    }

    @Command
    fun inputStop(invoke: Invoke) = inputResult(invoke) {
        RemoteInputService.connected?.stop()
        true
    }

    private var pendingScreen = false
    private var screenEdge = 1440

    @Command
    fun screenStart(invoke: Invoke) {
        host.runOnUiThread {
            if (pendingScreen) {
                invoke.reject("请先完成上次投屏授权")
                return@runOnUiThread
            }
            val manager = host.getSystemService(android.media.projection.MediaProjectionManager::class.java)
            screenEdge = invoke.parseArgs(ScreenOptions::class.java).edge
            pendingScreen = true
            try {
                startActivityForResult(invoke, requireNotNull(manager).createScreenCaptureIntent(), "screenPermission")
            } catch (_: Exception) {
                pendingScreen = false
                invoke.reject("无法请求录屏授权")
            }
        }
    }

    @ActivityCallback
    fun screenPermission(invoke: Invoke, result: ActivityResult) {
        val approved = pendingScreen && result.resultCode == Activity.RESULT_OK && result.data != null
        pendingScreen = false
        if (!approved) {
            invoke.reject("已取消录屏")
            return
        }
        try {
            ScreenService.ended = false
            val intent = Intent(host, ScreenService::class.java).putExtra("permission", result.data)
                .putExtra("edge", screenEdge)
            if (Build.VERSION.SDK_INT >= 26) host.startForegroundService(intent) else host.startService(intent)
            invoke.resolve(JSObject())
        } catch (_: Exception) { invoke.reject("无法启动投屏服务") }
    }

    @Command
    fun screenFrame(invoke: Invoke) {
        invoke.resolve(JSObject().apply {
            put("ended", ScreenService.ended)
            put("jpeg", ScreenService.latest.orEmpty())
        })
    }

    @Command
    fun screenStop(invoke: Invoke) {
        host.runOnUiThread {
            pendingScreen = false
            host.stopService(Intent(host, ScreenService::class.java))
            invoke.resolve(JSObject())
        }
    }

    // A declined notification permission must not block the underlying transfer.
    private fun askNotifications(invoke: Invoke, callback: String): Boolean {
        if (Build.VERSION.SDK_INT < 33 || granted(permission.POST_NOTIFICATIONS) ||
            preferences.getBoolean("asked_notifications", false)) return false
        preferences.edit().putBoolean("asked_notifications", true).apply()
        host.runOnUiThread { requestPermissionForAliases(arrayOf("notifications"), invoke, callback) }
        return true
    }

    @Command
    fun requestNotifications(invoke: Invoke) {
        if (!askNotifications(invoke, "mediaResult")) openSettings(invoke)
    }

    @Command
    fun startTransfer(invoke: Invoke) {
        if (!askNotifications(invoke, "transferAllowed")) transferAllowed(invoke)
    }

    @PermissionCallback
    fun transferAllowed(invoke: Invoke) {
        val args = invoke.parseArgs(TransferArgs::class.java)
        try {
            TransferService.start(host, args)
            invoke.resolve(JSObject())
        } catch (_: Exception) {
            TransferHistory.note(host, "前台传输启动受限，请回到应用后重试")
            invoke.reject("系统未允许启动前台传输，请回到应用后重试。")
        }
    }

    @PermissionCallback
    fun autoAllowed(invoke: Invoke) = mediaBackup(invoke)

    @Command
    fun mediaBackup(invoke: Invoke) {
        val args = invoke.parseArgs(AlbumOptions::class.java)
        if (args.mode in listOf("images", "videos", "both", "pickFolder") &&
            askNotifications(invoke, "autoAllowed")) return
        if (args.mode == "pickFolder") {
            host.runOnUiThread {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
                    putExtra(Intent.EXTRA_LOCAL_ONLY, true)
                }
                startActivityForResult(invoke, intent, "autoFolderResult")
            }
            return
        }
        authWorker.execute {
            try {
                invoke.resolve(AlbumWorker.configure(host.applicationContext, args))
            } catch (_: Exception) {
                invoke.reject("无法配置自动备份，请先连接网盘并在备份权限中允许访问所选类别的全部媒体。")
            }
        }
    }

    private val updateWorker = Executors.newSingleThreadExecutor()
    private val updates by lazy { UpdateDownload(host.applicationContext) }

    @Command
    fun enqueueUpdate(invoke: Invoke) {
        val args = invoke.parseArgs(UpdateArgs::class.java)
        updateWorker.execute {
            try {
                updates.enqueue(args)
                invoke.resolve(JSObject())
            } catch (_: Exception) {
                invoke.reject("请检查系统下载管理器是否已启用。")
            }
        }
    }

    @Command
    fun resetUpdate(invoke: Invoke) {
        updateWorker.execute {
            try {
                updates.clear(manual = true)
                invoke.resolve(JSObject())
            } catch (_: Exception) {
                invoke.reject("重置升级失败，请重试。")
            }
        }
    }

    @Command
    fun updateProgress(invoke: Invoke) {
        updateWorker.execute {
            try {
                invoke.resolve(updates.status())
            } catch (_: Exception) {
                invoke.reject("无法读取系统下载进度。")
            }
        }
    }

    @Command
    fun finishUpdate(invoke: Invoke) {
        updateWorker.execute {
            try {
                updates.verify()
                host.runOnUiThread {
                    if (!host.hasWindowFocus()) {
                        invoke.resolve(JSObject().apply { put("message", "deferred") })
                    } else {
                        updateWorker.execute { updates.clear() }
                        installUpdate(invoke)
                    }
                }
            } catch (_: Exception) {
                updates.clear()
                invoke.resolve(JSObject().apply { put("message", "安装包校验或保存失败，请检查剩余空间后重新下载。") })
            }
        }
    }

    private fun installUpdate(invoke: Invoke) {
        host.runOnUiThread {
            try {
                val file = updates.apk.canonicalFile
                check(file.parentFile == File(host.cacheDir, "updates").canonicalFile)
                val manager = host.packageManager
                @Suppress("DEPRECATION")
                val archive = checkNotNull(manager.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNATURES))
                @Suppress("DEPRECATION")
                val current = manager.getPackageInfo(host.packageName, PackageManager.GET_SIGNATURES)
                @Suppress("DEPRECATION")
                val problem = when {
                    archive.packageName != host.packageName -> "安装包与当前应用不同，请确认普通版或 Preview 版。"
                    archive.versionCode <= current.versionCode -> "安装包版本不高于当前版本，请重新检查更新。"
                    archive.signatures.isNullOrEmpty() || !archive.signatures.contentEquals(current.signatures) ->
                        "安装包签名不同，无法覆盖。请先保留本机配置，再迁移到固定签名版。"
                    else -> null
                }
                if (problem != null) {
                    invoke.resolve(JSObject().apply { put("message", problem) })
                    return@runOnUiThread
                }
                if (Build.VERSION.SDK_INT >= 26 && !manager.canRequestPackageInstalls()) {
                    startActivityForResult(invoke, Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + host.packageName)), "installPermissionResult")
                    return@runOnUiThread
                }
                val uri = androidx.core.content.FileProvider.getUriForFile(host,
                    host.packageName + ".fileprovider", file)
                host.startActivity(Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                })
                invoke.resolve(JSObject().apply { put("message", "请在系统安装界面确认升级。") })
            } catch (_: Exception) {
                invoke.reject("无法打开安装器")
            }
        }
    }

    @ActivityCallback
    fun installPermissionResult(invoke: Invoke, result: ActivityResult) {
        if (Build.VERSION.SDK_INT >= 26 && !host.packageManager.canRequestPackageInstalls()) {
            invoke.resolve(JSObject().apply { put("message", "未授予安装权限，已取消升级。") })
        } else {
            installUpdate(invoke)
        }
    }

    private fun addFloatingExit(frame: android.widget.FrameLayout, dialog: Dialog, label: String, fullscreen: Boolean = false): Button {
        val close = Button(host).apply {
            text = label
            setOnClickListener { dialog.dismiss() }
        }
        frame.addView(close, android.widget.FrameLayout.LayoutParams(-2, -2))
        val margin = 16 * host.resources.displayMetrics.density
        val slop = android.view.ViewConfiguration.get(host).scaledTouchSlop
        var startX = 0f
        var startY = 0f
        var originX = 0f
        var originY = 0f
        val prefs = if (fullscreen) host.getSharedPreferences("browser", 0) else null
        var xRatio = prefs?.getFloat("dot.x", 1f) ?: 1f
        var yRatio = prefs?.getFloat("dot.y", .72f) ?: 1f
        var dragging = false
        var bounds = androidx.core.graphics.Insets.NONE
        fun place(x: Float? = null, y: Float? = null) {
            val left = bounds.left + margin
            val top = bounds.top + margin
            val right = frame.width - bounds.right - close.width - margin
            val bottom = frame.height - bounds.bottom - close.height - margin
            val width = (right - left).coerceAtLeast(0f)
            val height = (bottom - top).coerceAtLeast(0f)
            if (x != null && width > 0) xRatio = ((x - left) / width).coerceIn(0f, 1f)
            if (y != null && height > 0) yRatio = ((y - top) / height).coerceIn(0f, 1f)
            close.x = left + width * xRatio
            close.y = top + height * yRatio
        }
        fun reposition() {
            if (!dragging) place()
        }
        androidx.core.view.ViewCompat.setOnApplyWindowInsetsListener(frame) { view, insets ->
            val safe = insets.getInsets(
                androidx.core.view.WindowInsetsCompat.Type.systemBars() or
                    androidx.core.view.WindowInsetsCompat.Type.displayCutout() or
                    androidx.core.view.WindowInsetsCompat.Type.ime()
            )
            bounds = safe
            if (!fullscreen) view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            view.post { reposition() }
            insets
        }
        frame.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> reposition() }
        close.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> reposition() }
        close.bringToFront()
        close.setOnTouchListener { view, event ->
            when (event.actionMasked) {
                android.view.MotionEvent.ACTION_DOWN -> {
                    view.parent.requestDisallowInterceptTouchEvent(true)
                    startX = event.rawX
                    startY = event.rawY
                    originX = view.x
                    originY = view.y
                    dragging = false
                }
                android.view.MotionEvent.ACTION_MOVE -> {
                    val dx = event.rawX - startX
                    val dy = event.rawY - startY
                    if (dragging || dx * dx + dy * dy > slop * slop) {
                        dragging = true
                        place(originX + dx, originY + dy)
                    }
                }
                android.view.MotionEvent.ACTION_UP, android.view.MotionEvent.ACTION_CANCEL -> {
                    view.parent.requestDisallowInterceptTouchEvent(false)
                    if (event.actionMasked == android.view.MotionEvent.ACTION_UP) {
                        if (dragging) prefs?.edit()?.putFloat("dot.x", xRatio)?.putFloat("dot.y", yRatio)?.apply()
                        else view.performClick()
                    }
                    dragging = false
                    reposition()
                }
            }
            true
        }
        return close
    }

    @Command
    fun browserBookmarks(invoke: Invoke) {
        val args = invoke.parseArgs(BookmarkArgs::class.java)
        host.runOnUiThread {
            try {
                val items = Bookmarks.edit(host, args.action, args.address, args.title, args.imported, args.category)
                invoke.resolve(JSObject().apply { put("items", Bookmarks.json(items)) })
            } catch (_: Exception) { invoke.reject("无法读写书签") }
        }
    }

    private var browserMenu: BrowserMenu? = null

    @Command
    fun browserProgress(invoke: Invoke) {
        val args = invoke.parseArgs(ProgressArgs::class.java)
        host.runOnUiThread {
            browserMenu?.update(args)
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun scanPair(invoke: Invoke) {
        host.runOnUiThread {
            try {
                val options = com.journeyapps.barcodescanner.ScanOptions()
                    .setDesiredBarcodeFormats(com.journeyapps.barcodescanner.ScanOptions.QR_CODE)
                    .setBeepEnabled(false).setOrientationLocked(false)
                    .setPrompt("扫描对方设备上的 AutoBackup 配对二维码")
                    .addExtra(com.google.zxing.client.android.Intents.Scan.MISSING_CAMERA_PERMISSION_DIALOG_MESSAGE,
                        "扫码需要相机权限，请在系统设置中允许访问相机。")
                startActivityForResult(invoke, options.createScanIntent(host), "pairScanned")
            } catch (_: RuntimeException) {
                invoke.reject("无法启动相机")
            }
        }
    }

    @ActivityCallback
    fun pairScanned(invoke: Invoke, result: ActivityResult) {
        val value = com.journeyapps.barcodescanner.ScanContract().parseResult(result.resultCode, result.data)
        invoke.resolve(JSObject().apply { put("code", value.contents.orEmpty()) })
    }

    @Command
    fun openBrowser(invoke: Invoke) {
        val args = invoke.parseArgs(BrowserArgs::class.java)
        host.runOnUiThread {
            if (browserMenu?.resumeIfPossible(args) == true) {
                invoke.resolve(JSObject())
                return@runOnUiThread
            }
            val dialog = androidx.activity.ComponentDialog(host, android.R.style.Theme_Material_Light_NoActionBar)
            val web = WebView(host)
            val profile = web.beginBrowserSession()
            val origins = mutableSetOf<String>()
            web.settings.javaScriptEnabled = true
            web.settings.domStorageEnabled = true
            web.configurePlayback(args.url)
            args.userAgent?.let { web.settings.userAgentString = it }
            web.settings.allowFileAccess = false
            web.settings.allowContentAccess = false
            val frame = android.widget.FrameLayout(host)
            frame.addView(web)
            val control = addFloatingExit(frame, dialog, "浏览器操作", true)
            val video = BrowserVideo(dialog, frame, web, control, args.videoDefaults)
            val menu = BrowserMenu(host, web, dialog, args, isTelevision())
            val fallback = args.desktopViewport?.let { web.configureDesktopViewport(it) }
            web.webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                    view.configurePlayback(url)
                    menu.setLoading(true)
                    if (profile == null) browserOrigin(url)?.let(origins::add)
                }

                override fun onLoadResource(view: WebView, url: String) {
                    if (profile == null) browserOrigin(url)?.let(origins::add)
                }

                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
                    if (request.isForMainFrame) menu.setLoading(false)
                }

                override fun onPageCommitVisible(view: WebView, url: String) {
                    fallback?.let { view.evaluateJavascript(it, null) }
                    video.pageReady()
                }

                override fun onPageFinished(view: WebView, url: String) {
                    if (view.url == url || view.progress == 100) menu.setLoading(false)
                    video.pageReady()
                    if (url.startsWith("https://github.com/")) {
                        args.githubArtifacts?.let { view.evaluateJavascript(it, null) }
                    }
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val url = request.url.toString()
                    if (request.isForMainFrame && url.startsWith("magnet:?", ignoreCase = true)) {
                        args.downloads.send(JSObject().apply {
                            put("tools", "open")
                            put("url", url)
                        })
                        dialog.dismiss()
                        return true
                    }
                    val name = directDownloadName(url, request.isForMainFrame, request.method)
                    if (name != null) {
                        menu.confirmDownload(url, name)
                        return true
                    }
                    return request.url.scheme !in setOf("http", "https")
                }
            }
            web.setDownloadListener { url, agent, disposition, mime, _ ->
                menu.setLoading(false)
                menu.enqueue(url, agent, URLUtil.guessFileName(url, disposition, mime))
            }
            browserMenu = menu
            menu.attach(control)
            dialog.setContentView(frame)
            dialog.setOnDismissListener {
                if (browserMenu === menu) browserMenu = null
                menu.close()
                video.onHideCustomView()
                frame.removeView(web)
                // Closing the UI and finishing asynchronous storage deletion
                // are separate events. Never include the page URL in either.
                val channel = args.downloads
                runCatching { channel.send(JSObject().apply { put("tools", "closed") }) }
                web.endBrowserSession(profile, origins) { step, state ->
                    runCatching {
                        channel.send(JSObject().apply {
                            put("tools", "cleanup")
                            put("step", step)
                            put("state", state)
                        })
                    }
                }
            }
            dialog.window?.let { window ->
                androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, false)
                if (Build.VERSION.SDK_INT >= 28) {
                    window.attributes = window.attributes.apply {
                        layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= 30)
                            android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                        else android.view.WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                    }
                }
            }
            dialog.show()
            dialog.window?.let { window ->
                val controller = androidx.core.view.WindowCompat.getInsetsController(window, window.decorView)
                controller.systemBarsBehavior = androidx.core.view.WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                controller.hide(androidx.core.view.WindowInsetsCompat.Type.systemBars())
            }
            menu.navigate(args.url, initial = true)
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun openDownloadFolder(invoke: Invoke) {
        host.runOnUiThread {
            val relative = if (Build.VERSION.SDK_INT >= 29) "Download"
                else "Android/data/${host.packageName}/files/Download"
            val uri = DocumentsContract.buildDocumentUri(
                "com.android.externalstorage.documents", "primary:$relative")
            val folder = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, DocumentsContract.Document.MIME_TYPE_DIR)
            }
            try {
                host.startActivity(folder)
                invoke.resolve(JSObject())
            } catch (_: Exception) {
                try {
                    if (Build.VERSION.SDK_INT < 29) throw IllegalStateException()
                    host.startActivity(Intent(android.app.DownloadManager.ACTION_VIEW_DOWNLOADS))
                    invoke.resolve(JSObject())
                } catch (_: Exception) {
                    invoke.reject("请使用文件管理器打开 $relative")
                }
            }
        }
    }

    @Command
    fun saveBrowserDownload(invoke: Invoke) = backupWork(invoke) {
        val args = invoke.parseArgs(BackupSaveArgs::class.java)
        val source = File(args.path)
        val location = if (Build.VERSION.SDK_INT >= 29) {
            val resolver = host.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, args.name)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = checkNotNull(resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
            try {
                source.inputStream().use { input ->
                    checkNotNull(resolver.openOutputStream(uri)).use { output -> input.copyTo(output) }
                }
                check(resolver.update(uri, ContentValues().apply {
                    put(MediaStore.Downloads.IS_PENDING, 0)
                }, null, null) == 1)
                val savedName = resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)
                    ?.use { cursor -> if (cursor.moveToFirst()) cursor.getString(0) else null } ?: args.name
                "Download/$savedName"
            } catch (error: Exception) {
                resolver.delete(uri, null, null)
                throw error
            }
        } else {
            val directory = checkNotNull(host.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS))
            val destination = (0 until 1000).asSequence()
                .map { index -> File(directory, if (index == 0) args.name else "$index-${args.name}") }
                .first { it.createNewFile() }
            try {
                source.inputStream().use { input -> destination.outputStream().use { output -> input.copyTo(output) } }
            } catch (error: Exception) {
                destination.delete()
                throw error
            }
            destination.absolutePath
        }
        invoke.resolve(JSObject().apply { put("location", location) })
    }

    private val baiduAuthStore by lazy { BaiduKeyRecovery(host.applicationContext) }
    private val authWorker = Executors.newSingleThreadExecutor()

    @Command
    fun profileHistory(invoke: Invoke) {
        authWorker.execute {
            invoke.resolve(JSObject().apply { put("items", JSONArray(ProfileFile.history(host))) })
        }
    }

    @Command
    fun localProfile(invoke: Invoke) {
        if (Build.VERSION.SDK_INT < 26) {
            invoke.reject("本地配置迁移需要 Android 8 或更新版本。")
            return
        }
        val args = invoke.parseArgs(ProfileArgs::class.java)
        if (args.action == "history") {
            processProfile(invoke, null)
            return
        }
        val exporting = args.action == "export"
        host.runOnUiThread {
            val intent = Intent(if (exporting) Intent.ACTION_CREATE_DOCUMENT else Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (exporting) "application/octet-stream" else "*/*"
                putExtra(Intent.EXTRA_LOCAL_ONLY, true)
                if (exporting) putExtra(Intent.EXTRA_TITLE, "AutoBackup-${System.currentTimeMillis()}.abprofile")
            }
            startActivityForResult(invoke, intent, "localProfileResult")
        }
    }

    @ActivityCallback
    fun localProfileResult(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (uri == null || result.resultCode != Activity.RESULT_OK) {
            invoke.resolve(JSObject().apply { put("done", false) })
            return
        }
        processProfile(invoke, uri)
    }

    private fun processProfile(invoke: Invoke, uri: Uri?) {
        authWorker.execute {
            try {
                val args = invoke.parseArgs(ProfileArgs::class.java)
                val result = ProfileFile.transfer(host, uri, args)
                if (args.action == "export") {
                    invoke.resolve(result)
                    return@execute
                }
                val record = org.json.JSONObject(result.getString("record"))
                val app = record.getJSONObject("app")
                val key = app.getString("client_id")
                require(key.isNotBlank() && app.getString("client_secret").isNotBlank())
                val login = if (record.isNull("tokens")) "未包含登录令牌，恢复后需重新授权" else "包含登录令牌，过期时需重新授权"
                val settings = if (result.has("settings")) org.json.JSONObject(result.getString("settings")) else null
                val scopeLabels = mapOf("images" to "所有图片", "videos" to "所有视频",
                    "folder" to "指定文件夹", "files" to "指定文件", "both" to "图片和视频", "off" to "关闭")
                val summary = if (settings == null) "旧版配置不含备份范围和局域网设置。" else {
                    val scopes = settings.getJSONArray("scopes")
                    val names = (0 until scopes.length()).map { scopeLabels[scopes.getString(it)] }.joinToString("、")
                    val mode = scopeLabels[settings.getString("mode")]
                    "备份范围：${names.ifEmpty { "未选择" }}\n后台自动备份：$mode\n局域网用户名：" +
                        (if (settings.isNull("lan")) "未设置" else settings.getString("lan"))
                }
                val bookmarks = settings?.optJSONArray("bookmarks")?.let { "\n浏览器书签：${it.length()} 条，合并并保留本机同名网址" }.orEmpty()
                val message = "App Key：••••${key.takeLast(4)}，含 Secret Key\n$login\n网盘目录：${result.getString("folder")}\n$summary$bookmarks\n\n将替换当前凭据。已开启的后台备份会按恢复后的设置运行。"
                host.runOnUiThread {
                    fun cancel() = invoke.resolve(JSObject().apply { put("done", false) })
                    if (host.isFinishing || host.isDestroyed) { cancel(); return@runOnUiThread }
                    android.app.AlertDialog.Builder(host).setTitle("确认恢复历史备份？")
                        .setMessage(message)
                        .setNegativeButton("取消") { _, _ -> cancel() }
                        .setOnCancelListener { cancel() }
                        .setPositiveButton("确认恢复") { _, _ -> invoke.resolve(result) }
                        .show()
                }
            } catch (_: Exception) {
                invoke.reject("无法读写配置，请检查文件、备份密码和手机存储。")
            }
        }
    }

    @Command
    fun baiduRecoveryStatus(invoke: Invoke) {
        invoke.resolve(JSObject().apply { put("status", baiduAuthStore.status) })
    }

    @Command
    fun cloudTargets(invoke: Invoke) {
        val value = invoke.parseArgs(BaiduAuthArgs::class.java).value
        authWorker.execute {
            try {
                invoke.resolve(CloudTargets.manage(host.applicationContext, org.json.JSONObject(requireNotNull(value))))
            } catch (_: Exception) { invoke.reject("无法访问云盘凭据") }
        }
    }

    @Command
    fun readBaiduAuth(invoke: Invoke) {
        authWorker.execute {
            try {
                val value = baiduAuthStore.read()
                invoke.resolve(JSObject().apply { if (value != null) put("value", value) })
            } catch (_: Exception) {
                invoke.reject("无法读取安全凭据")
            }
        }
    }

    @Command
    fun writeBaiduAuth(invoke: Invoke) {
        val value = invoke.parseArgs(BaiduAuthArgs::class.java).value
        authWorker.execute {
            try {
                if (value == null || org.json.JSONObject(value).isNull("tokens")) {
                    AlbumWorker.disable(host.applicationContext)
                    CloudTargets.pauseAll(host.applicationContext)
                }
                baiduAuthStore.write(value)
                invoke.resolve(JSObject())
            } catch (_: Exception) {
                invoke.reject("无法更新安全凭据")
            }
        }
    }

    // A WebView File cannot be read reliably once Android suspends the page.
    // Only opaque IDs leave the picker; never accept a caller-supplied URI/path.
    private val lanSources = LinkedHashMap<String, Uri>()

    @Command
    fun pickLanFiles(invoke: Invoke) {
        val images = invoke.parseArgs(LanDocumentArgs::class.java).images
        host.runOnUiThread {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (images) "image/*" else "*/*"
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                putExtra(Intent.EXTRA_LOCAL_ONLY, true)
            }
            startActivityForResult(invoke, intent, "lanFilesResult")
        }
    }

    @ActivityCallback
    fun lanFilesResult(invoke: Invoke, result: ActivityResult) = backupWork(invoke) {
        val items = JSONArray()
        val data = result.data
        if (result.resultCode == Activity.RESULT_OK && data != null) {
            val uris = linkedSetOf<Uri>()
            data.data?.let(uris::add)
            data.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(uris::add)
            }
            require(uris.size <= 512)
            val columns = arrayOf(android.provider.OpenableColumns.DISPLAY_NAME, android.provider.OpenableColumns.SIZE)
            for (uri in uris) {
                require(uri.scheme == "content")
                checkNotNull(host.contentResolver.query(uri, columns, null, null, null)).use { cursor ->
                    check(cursor.moveToFirst() && !cursor.isNull(1))
                    val id = java.util.UUID.randomUUID().toString()
                    if (lanSources.size >= 1024) lanSources.remove(lanSources.keys.first())
                    lanSources[id] = uri
                    items.put(JSObject().apply {
                        put("id", id)
                        put("name", cursor.getString(0) ?: "file")
                        put("size", cursor.getLong(1))
                    })
                }
            }
        }
        invoke.resolve(JSObject().apply { put("items", items) })
    }

    @Command
    fun openLanSource(invoke: Invoke) = backupWork(invoke) {
        val id = invoke.parseArgs(LanDocumentArgs::class.java).id
        val uri = checkNotNull(lanSources[id])
        val file = checkNotNull(host.contentResolver.openFileDescriptor(uri, "r"))
        file.use { invoke.resolve(JSObject().apply { put("fd", file.detachFd()) }) }
    }

    private val backupWorker = Executors.newSingleThreadExecutor()
    private external fun manualActive(id: Long): Boolean
    private var selection = java.util.UUID.randomUUID().toString()
    private val backupSources = mutableListOf<Uri>()

    private fun backupWork(invoke: Invoke, action: () -> Unit) {
        backupWorker.execute {
            try {
                action()
            } catch (_: Exception) {
                invoke.reject("无法读取或保存备份文件，请检查系统权限及剩余存储空间")
            }
        }
    }

    @Command
    fun selectBackupSources(invoke: Invoke) {
        val mode = invoke.parseArgs(BackupSelectionArgs::class.java).mode
        if (mode == "files" || mode == "single") {
            host.runOnUiThread {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = "*/*"
                    putExtra(Intent.EXTRA_ALLOW_MULTIPLE, mode != "single")
                }
                startActivityForResult(invoke, intent, "backupFilesResult")
            }
            return
        }
        if (mode == "folder") {
            host.runOnUiThread {
                startActivityForResult(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), "backupFolderResult")
            }
            return
        }
        backupWork(invoke) {
            val collection = when (mode) {
                "images" -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                "videos" -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                else -> { invoke.reject("未知的备份范围"); return@backupWork }
            }
            val permissionName = when {
                Build.VERSION.SDK_INT < 33 -> permission.READ_EXTERNAL_STORAGE
                mode == "images" -> permission.READ_MEDIA_IMAGES
                else -> permission.READ_MEDIA_VIDEO
            }
            if (!granted(permissionName)) {
                invoke.reject("请在下方的相册权限中允许访问该类别的所有媒体")
                return@backupWork
            }
            val sources = mutableListOf<Pair<Uri, String>>()
            val columns = arrayOf(MediaStore.MediaColumns._ID, MediaStore.MediaColumns.DISPLAY_NAME)
            val resolver = host.contentResolver
            checkNotNull(resolver.query(collection, columns, null, null, null)).use { cursor ->
                while (cursor.moveToNext()) {
                    val uri = ContentUris.withAppendedId(collection, cursor.getLong(0))
                    sources.add(uri to (cursor.getString(1) ?: "media"))
                }
            }
            resolveBackupSources(invoke, sources)
        }
    }

    @ActivityCallback
    fun backupFilesResult(invoke: Invoke, result: ActivityResult) {
        val data = result.data
        if (result.resultCode != Activity.RESULT_OK || data == null) {
            invoke.resolve(JSObject().apply { put("cancelled", true) })
            return
        }
        backupWork(invoke) {
            val uris = linkedSetOf<Uri>()
            data.data?.let { uris.add(it) }
            data.clipData?.let { clip ->
                for (index in 0 until clip.itemCount) {
                    clip.getItemAt(index).uri?.let { uris.add(it) }
                }
            }
            val column = android.provider.OpenableColumns.DISPLAY_NAME
            val sources = uris.filter { it.scheme == "content" }.map { uri ->
                val name = host.contentResolver.query(uri, arrayOf(column), null, null, null)
                    ?.use { if (it.moveToFirst()) it.getString(0) else null }
                uri to (name ?: "file")
            }
            resolveBackupSources(invoke, sources)
        }
    }

    @ActivityCallback
    fun autoFolderResult(invoke: Invoke, result: ActivityResult) {
        val tree = result.data?.data
        val args = invoke.parseArgs(AlbumOptions::class.java)
        authWorker.execute {
            try {
                if (result.resultCode != Activity.RESULT_OK || tree == null) {
                    args.mode = null
                    invoke.resolve(AlbumWorker.configure(host, args))
                } else {
                    invoke.resolve(AlbumWorker.configure(host, args, tree))
                }
            } catch (_: Exception) {
                invoke.reject("无法持续读取此文件夹，请选择手机本地的其他文件夹。")
            }
        }
    }

    @ActivityCallback
    fun backupFolderResult(invoke: Invoke, result: ActivityResult) {
        val tree = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || tree == null) {
            invoke.resolve(JSObject().apply { put("cancelled", true) })
            return
        }
        backupWork(invoke) {
            val sources = mutableListOf<Pair<Uri, String>>()
            walkDocuments(host, tree) { uri, name -> sources.add(uri to name) }
            resolveBackupSources(invoke, sources)
        }
    }

    private fun resolveBackupSources(invoke: Invoke, sources: List<Pair<Uri, String>>) {
        if (!invoke.parseArgs(BackupSelectionArgs::class.java).append) {
            selection = java.util.UUID.randomUUID().toString()
            backupSources.clear()
        }
        val single = invoke.parseArgs(BackupSelectionArgs::class.java).mode == "single"
        val seen = backupSources.toHashSet()
        val items = JSONArray()
        sources.forEach { (uri, name) ->
            if (!seen.add(uri)) {
                if (single) items.put(JSObject().apply { put("index", backupSources.indexOf(uri)); put("name", name); put("selection", selection) })
                return@forEach
            }
            val index = backupSources.size
            backupSources.add(uri)
            items.put(JSObject().apply { put("index", index); put("name", name); put("selection", selection) })
        }
        invoke.resolve(JSObject().apply { put("items", items) })
    }

    @Command
    fun stageBackupSource(invoke: Invoke) = backupWork(invoke) {
        val args = invoke.parseArgs(BackupSourceArgs::class.java)
        check(args.selection == null || args.selection == selection)
        val uri = backupSources[args.index]
        val file = File.createTempFile("backup-source-", ".tmp", host.cacheDir)
        try {
            checkNotNull(host.contentResolver.openInputStream(uri)).use { input ->
                file.outputStream().use { output ->
                    val buffer = ByteArray(256 * 1024)
                    while (true) {
                        check(manualActive(args.job))
                        val n = input.read(buffer)
                        if (n < 0) break
                        output.write(buffer, 0, n)
                    }
                }
            }
            invoke.resolve(JSObject().apply { put("path", file.absolutePath) })
        } catch (error: Exception) {
            file.delete()
            throw error
        }
    }

    @Command
    fun saveBackupDownload(invoke: Invoke) {
        val args = invoke.parseArgs(BackupSaveArgs::class.java)
        host.runOnUiThread {
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "application/octet-stream"
                putExtra(Intent.EXTRA_TITLE, args.name)
            }
            startActivityForResult(invoke, intent, "backupSaveResult")
        }
    }

    @ActivityCallback
    fun backupSaveResult(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            invoke.resolve(JSObject().apply { put("saved", false) })
            return
        }
        backupWork(invoke) {
            val args = invoke.parseArgs(BackupSaveArgs::class.java)
            try {
                File(args.path).inputStream().use { input ->
                    checkNotNull(host.contentResolver.openOutputStream(uri, "wt")).use { output ->
                        input.copyTo(output)
                    }
                }
            } catch (error: Exception) {
                runCatching { DocumentsContract.deleteDocument(host.contentResolver, uri) }
                throw error
            }
            invoke.resolve(JSObject().apply { put("saved", true) })
        }
    }

    @Command
    fun openAuthorizationPage(invoke: Invoke) {
        val address = invoke.parseArgs(AuthorizationPageArgs::class.java).url
        host.runOnUiThread {
            val dialog = Dialog(host, android.R.style.Theme_Material_Light_NoActionBar)
            val frame = android.widget.FrameLayout(host)
            val web = WebView(host)
            val profile = web.beginBrowserSession()
            val origins = mutableSetOf<String>()
            web.settings.javaScriptEnabled = true
            web.settings.domStorageEnabled = true
            web.settings.allowFileAccess = false
            web.settings.allowContentAccess = false
            web.webViewClient = object : WebViewClient() {
                override fun onLoadResource(view: WebView, url: String) {
                    if (profile == null) browserOrigin(url)?.let(origins::add)
                }

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    val uri = request.url
                    return uri.scheme != "https" &&
                        !(uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == 8787)
                }
            }
            frame.addView(web)
            addFloatingExit(frame, dialog, "关闭浏览器")
            dialog.setContentView(frame)
            dialog.setOnDismissListener {
                frame.removeView(web)
                web.endBrowserSession(profile, origins)
            }
            dialog.show()
            web.loadUrl(address)
            invoke.resolve(JSObject())
        }
    }

    private val preferences by lazy { host.getSharedPreferences("backup-permissions", Activity.MODE_PRIVATE) }
    private fun granted(name: String) = host.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED

    private fun mediaStatus(): String {
        if (Build.VERSION.SDK_INT < 33) {
            if (granted(permission.READ_EXTERNAL_STORAGE)) return "granted"
        } else {
            val images = granted(permission.READ_MEDIA_IMAGES)
            val videos = granted(permission.READ_MEDIA_VIDEO)
            if (images && videos) return "granted"
            if (images || videos || (Build.VERSION.SDK_INT >= 34 &&
                    granted(permission.READ_MEDIA_VISUAL_USER_SELECTED))) return "limited"
        }
        return if (preferences.getBoolean("requested_media", false)) "denied" else "prompt"
    }

    @Command
    fun status(invoke: Invoke) {
        val manager = host.getSystemService(ActivityManager::class.java)
        val restricted = Build.VERSION.SDK_INT >= 28 && manager.isBackgroundRestricted
        invoke.resolve(JSObject().apply {
            SpecialAccess(host).status(this)
            put("notifications", host.getSystemService(android.app.NotificationManager::class.java).areNotificationsEnabled())
            put("transferHistory", TransferHistory.summary(host))
            put("media", mediaStatus())
            put("background", if (restricted) "restricted" else "system_managed")
        })
    }

    private fun requestAccess(invoke: Invoke, action: String) {
        host.runOnUiThread {
            if (SpecialAccess(host).open(action)) status(invoke)
            else invoke.reject("此设备无法打开对应的特殊权限设置")
        }
    }

    @Command
    fun requestBackground(invoke: Invoke) = requestAccess(invoke, "battery")

    @Command
    fun requestOverlay(invoke: Invoke) = requestAccess(invoke, "overlay")

    @Command
    fun requestAllFiles(invoke: Invoke) = requestAccess(invoke, "allFiles")

    @Command
    fun requestMedia(invoke: Invoke) {
        host.runOnUiThread {
            val current = mediaStatus()
            if (current == "granted") {
                status(invoke)
                return@runOnUiThread
            }
            val permissions = if (Build.VERSION.SDK_INT >= 33) {
                arrayOf(permission.READ_MEDIA_IMAGES, permission.READ_MEDIA_VIDEO)
            } else {
                arrayOf(permission.READ_EXTERNAL_STORAGE)
            }
            if (current == "denied" && permissions.none(host::shouldShowRequestPermissionRationale)) {
                openSettings(invoke)
                return@runOnUiThread
            }
            preferences.edit().putBoolean("requested_media", true).apply()
            val aliases = when {
                Build.VERSION.SDK_INT >= 34 -> arrayOf("media", "selection")
                Build.VERSION.SDK_INT >= 33 -> arrayOf("media")
                else -> arrayOf("legacy")
            }
            requestPermissionForAliases(aliases, invoke, "mediaResult")
        }
    }

    @PermissionCallback
    fun mediaResult(invoke: Invoke) = status(invoke)

    private var discoveryLock: WifiManager.MulticastLock? = null

    @Command
    fun startDiscovery(invoke: Invoke) {
        host.runOnUiThread {
            try {
                if (discoveryLock == null) {
                    val wifi = host.applicationContext.getSystemService(WifiManager::class.java)
                    discoveryLock = wifi.createMulticastLock("AutoBackup discovery").apply {
                        setReferenceCounted(false)
                        acquire()
                    }
                }
                invoke.resolve(JSObject())
            } catch (_: SecurityException) {
                invoke.reject("无法启用 Wi-Fi 设备发现")
            }
        }
    }

    @Command
    fun stopDiscovery(invoke: Invoke) {
        host.runOnUiThread {
            discoveryLock?.let { if (it.isHeld) it.release() }
            discoveryLock = null
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun requestLan(invoke: Invoke) {
        host.runOnUiThread {
            if (Build.VERSION.SDK_INT < 37 || granted(LAN_PERMISSION)) {
                invoke.resolve(JSObject().apply { put("granted", true) })
            } else if (preferences.getBoolean("requested_lan", false)
                && !host.shouldShowRequestPermissionRationale(LAN_PERMISSION)) {
                openSettings(invoke)
            } else {
                preferences.edit().putBoolean("requested_lan", true).apply()
                requestPermissionForAliases(arrayOf("lan"), invoke, "lanResult")
            }
        }
    }

    @PermissionCallback
    fun lanResult(invoke: Invoke) {
        invoke.resolve(JSObject().apply { put("granted", granted(LAN_PERMISSION)) })
    }

    @Command
    fun openSettings(invoke: Invoke) {
        host.runOnUiThread {
            try {
                host.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", host.packageName, null)))
                status(invoke)
            } catch (_: android.content.ActivityNotFoundException) {
                invoke.reject("系统无法打开应用设置")
            }
        }
    }
}
