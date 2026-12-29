package com.qiphon.autobackup.permissions

import android.net.Uri
import android.view.View
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.ComponentDialog
import androidx.activity.addCallback

internal fun WebView.configurePlayback(url: String) {
    val host = Uri.parse(url).host.orEmpty().lowercase().trimEnd('.')
    settings.mediaPlaybackRequiresUserGesture = host != "yangshipin.cn" && !host.endsWith(".yangshipin.cn")
}

/** Handles both the page's HTML fullscreen player and the browser menu's in-place video. */
internal class BrowserVideo(
    private val dialog: ComponentDialog,
    private val frame: FrameLayout,
    private val web: WebView,
    private val button: View,
    script: String
) : WebChromeClient() {
    private var custom: View? = null
    private var callback: CustomViewCallback? = null
    private var checkingBack = false
    private val fallback = web.installVideoDefaults(script)

    init {
        web.webChromeClient = this
        dialog.onBackPressedDispatcher.addCallback {
            if (custom != null) {
                onHideCustomView()
            } else if (!checkingBack) {
                checkingBack = true
                web.evaluateJavascript("window.__autoBackupVideo && window.__autoBackupVideo.exit()") { result ->
                    checkingBack = false
                    if (result != "true" && dialog.isShowing && custom == null) dialog.cancel()
                }
            }
        }
    }

    fun pageReady() {
        fallback?.let { web.evaluateJavascript(it, null) }
    }

    override fun onShowCustomView(view: View, callback: CustomViewCallback) {
        if (custom != null || !dialog.isShowing) {
            callback.onCustomViewHidden()
            return
        }
        this.callback = callback
        custom = view
        button.visibility = View.INVISIBLE
        frame.addView(view, FrameLayout.LayoutParams(-1, -1))
        view.requestFocus()
    }

    override fun onHideCustomView() {
        val view = custom ?: return
        custom = null
        frame.removeView(view)
        button.visibility = View.VISIBLE
        val previous = callback
        callback = null
        previous?.onCustomViewHidden()
        if (dialog.isShowing) web.requestFocus()
    }
}
