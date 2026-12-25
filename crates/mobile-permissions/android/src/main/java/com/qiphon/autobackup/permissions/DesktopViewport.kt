package com.qiphon.autobackup.permissions

import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

// Older WebView providers need the script at page commit instead of document start.
internal fun WebView.configureDesktopViewport(script: String): String? {
    settings.apply {
        useWideViewPort = true
        loadWithOverviewMode = true
        setSupportZoom(true)
        builtInZoomControls = true
        displayZoomControls = false
    }
    isHorizontalScrollBarEnabled = true
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return script
    WebViewCompat.addDocumentStartJavaScript(this, script, setOf("*"))
    return null
}
