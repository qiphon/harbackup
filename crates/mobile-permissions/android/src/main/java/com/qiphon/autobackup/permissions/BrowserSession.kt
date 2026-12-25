package com.qiphon.autobackup.permissions

import android.net.Uri
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewDatabase
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.UUID

private const val PREFIX = "autobackup-browser-"

private fun deleteProfile(name: String): String = try {
    if (ProfileStore.getInstance().deleteProfile(name)) "requested" else "ok"
} catch (_: IllegalStateException) {
    "deferred" // Retried in beginBrowserSession after the next process start.
} catch (_: Exception) {
    "error"
}

internal fun WebView.beginBrowserSession(): String? {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return null
    val store = ProfileStore.getInstance()
    store.allProfileNames.filter { it.startsWith(PREFIX) }.forEach { deleteProfile(it) }
    val name = PREFIX + UUID.randomUUID()
    WebViewCompat.setProfile(this, name)
    return name
}

internal fun WebView.browserCookies(url: String): String? {
    val cookies = if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
        WebViewCompat.getProfile(this).cookieManager
    } else CookieManager.getInstance()
    return cookies.getCookie(url)
}

internal fun WebView.installVideoDefaults(script: String): String? {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return script
    WebViewCompat.addDocumentStartJavaScript(this, script, setOf("*"))
    return null
}

// Legacy providers share WebStorage with Tauri. Never erase the app's own origin.
internal fun browserOrigin(url: String): String? {
    val uri = Uri.parse(url)
    val host = uri.host?.lowercase()?.trimEnd('.') ?: return null
    if (uri.scheme !in listOf("http", "https") || host == "localhost" || host.endsWith(".localhost")
        || (host in listOf("127.0.0.1", "[::1]") && uri.port == 1420)) return null
    return "${uri.scheme}://$host" + if (uri.port >= 0) ":${uri.port}" else ""
}

private typealias Report = (String, String) -> Unit

// One callback per category, including when an OEM WebView never calls back.
// A late completion can still update the log after a timeout.
private fun awaitResult(step: String, report: Report): (String) -> Unit {
    val handler = android.os.Handler(android.os.Looper.getMainLooper())
    val timeout = Runnable { report(step, "timedOut") }
    handler.postDelayed(timeout, 5000)
    return { state ->
        handler.removeCallbacks(timeout)
        report(step, state)
    }
}

private fun removeCookies(cookies: CookieManager, report: Report, after: () -> Unit = {}) {
    val done = awaitResult("cookies", report)
    try {
        cookies.removeAllCookies {
            // A false callback also means the jar was already empty.
            done(runCatching {
                cookies.flush()
                if (cookies.hasCookies()) "partial" else "verified"
            }.getOrDefault("error"))
            after()
        }
    } catch (_: Exception) {
        done("error")
        after()
    }
}

internal fun WebView.endBrowserSession(profile: String?, origins: Set<String>, report: Report = { _, _ -> }) {
    try {
        cleanSession(profile, origins, report)
    } catch (_: Exception) {
        report("session", "error")
        runCatching { destroy() }
    }
}

@Suppress("DEPRECATION")
private fun WebView.cleanSession(profile: String?, origins: Set<String>, report: Report) {
    fun clear(step: String, vararg tasks: () -> Unit) {
        val results = tasks.map { runCatching(it).isSuccess }
        report(step, when {
            results.all { it } -> if (step == "session") "ok" else "requested"
            results.any { it } -> "partial"
            else -> "error"
        })
    }
    val isolated = profile?.let { WebViewCompat.getProfile(this) }
    val cookies = isolated?.cookieManager ?: CookieManager.getInstance()
    val storage = isolated?.webStorage ?: WebStorage.getInstance()
    val geo = isolated?.geolocationPermissions ?: GeolocationPermissions.getInstance()
    val modern = WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)
    clear("webview", { stopLoading() }, { clearHistory() }, { clearFormData() },
        { clearCache(true) }, { clearSslPreferences() })
    clear("credentials", { WebViewDatabase.getInstance(context).clearFormData() },
        { WebViewDatabase.getInstance(context).clearHttpAuthUsernamePassword() },
        { WebViewDatabase.getInstance(context).clearUsernamePassword() })
    val certs = awaitResult("certificates", report)
    runCatching { WebView.clearClientCertPreferences { certs("ok") } }.onFailure { certs("error") }

    if (profile != null) {
        clear("location", { geo.clearAll() })
        clear("session", { destroy() })
        val finish = { report("profile", deleteProfile(profile)) }
        if (modern) {
            val done = awaitResult("profileStorage", report)
            try {
                WebStorageCompat.deleteBrowsingData(storage) {
                    done("ok")
                    if (runCatching { cookies.hasCookies() }.getOrDefault(true)) {
                        removeCookies(cookies, report, finish)
                    } else {
                        report("cookies", "verified")
                        finish()
                    }
                }
                return
            } catch (_: Exception) { done("error") }
        }
        // This is safe only for an isolated profile, never for the app store.
        report("webStorage", runCatching { storage.deleteAllData(); "requested" }.getOrDefault("error"))
        removeCookies(cookies, report, finish)
        return
    }

    val current = url?.let(::browserOrigin)
    val sites = origins.toMutableSet()
    current?.let(sites::add)
    removeCookies(cookies, report)
    if (sites.isNotEmpty()) {
        clear("location", { sites.forEach { geo.clear(it) } })
    }
    if (modern && sites.isNotEmpty()) {
        val done = awaitResult("siteStorage", report)
        var pending = sites.size
        var failed = false
        fun complete() {
            pending--
            if (pending == 0) done(if (failed) "partial" else "ok")
        }
        for (site in sites) {
            try {
                WebStorageCompat.deleteBrowsingDataForSite(storage, site) { complete() }
            } catch (_: Exception) {
                failed = true
                runCatching { storage.deleteOrigin(site) }
                complete()
            }
        }
        if (!failed) {
            clear("session", { destroy() })
            return
        }
    }
    // Old providers may support only WebSQL here. Never deleteAllData on
    // the shared profile, which also contains the main application's settings.
    if (!modern) {
        val done = awaitResult("webStorage", report)
        var failed = false
        fun remove(site: String) {
            runCatching { storage.deleteOrigin(site) }.onFailure { failed = true }
        }
        sites.forEach(::remove)
        try {
            storage.getOrigins { known ->
                known?.keys?.filterIsInstance<String>()?.mapNotNull(::browserOrigin)
                    ?.filterNot { it in sites }?.forEach(::remove)
                done(if (failed) "partial" else "requested")
            }
        } catch (_: Exception) { done("partial") }
    }
    report("legacy", "unconfirmed")
    if (current == null) clear("session", { destroy() })
    else clearDocument(report)
}

private fun WebView.clearDocument(report: Report) {
    val handler = android.os.Handler(android.os.Looper.getMainLooper())
    val stores = listOf("localStorage", "sessionStorage", "indexedDB", "cacheStorage", "workers")
    var ended = false
    fun finish(state: String? = null) {
        if (ended) return
        ended = true
        handler.removeCallbacksAndMessages(null)
        if (state != null) report("document", state)
        report("session", runCatching { destroy(); "ok" }.getOrDefault("error"))
    }
    // No bridge is exposed to the page. Treat returned data as untrusted.
    fun checkCompletion() {
        if (ended) return
        try {
            evaluateJavascript("window.__abStorageCleared === true ? window.__abStorageResults : null") { raw ->
                if (ended) return@evaluateJavascript
                if (raw == null || raw == "null") {
                    handler.postDelayed({ checkCompletion() }, 50)
                    return@evaluateJavascript
                }
                val results = runCatching { org.json.JSONArray(raw.take(160)) }.getOrNull()
                stores.forEachIndexed { index, step ->
                    val status = results?.optString(index)
                    report(step, when (status) {
                        "ok", "error", "blocked", "unavailable", "partial" -> status
                        else -> "unconfirmed"
                    })
                }
                finish()
            }
        } catch (_: Exception) { finish("error") }
    }
    handler.postDelayed({ finish("timedOut") }, 1000)
    try { evaluateJavascript(LEGACY_CLEANUP) { checkCompletion() } }
    catch (_: Exception) { finish("error") }
}

private const val LEGACY_CLEANUP = """
(() => {
  window.__abStorageCleared = false;
  const attempt = work => Promise.resolve().then(work).catch(() => "error");
  const clear = storage => {
    if (!storage) return "unavailable";
    storage.clear();
    return storage.length === 0 ? "ok" : "partial";
  };
  const removeDB = name => new Promise(resolve => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve("ok");
    request.onerror = () => resolve("error");
    request.onblocked = () => resolve("blocked");
  });
  const results = list => list.includes("blocked") ? "blocked"
    : list.every(value => value === "ok" || value === true) ? "ok" : "partial";
  Promise.all([
    attempt(() => clear(localStorage)),
    attempt(() => clear(sessionStorage)),
    attempt(() => typeof indexedDB === "undefined" || !indexedDB || !indexedDB.databases ? "unavailable"
      : indexedDB.databases().then(dbs => Promise.all(dbs.map(db => removeDB(db.name)))).then(results)),
    attempt(() => typeof caches === "undefined" || !caches ? "unavailable"
      : caches.keys().then(keys => Promise.all(keys.map(key => caches.delete(key)))).then(results)),
    attempt(() => !navigator.serviceWorker ? "unavailable"
      : navigator.serviceWorker.getRegistrations().then(list => Promise.all(list.map(r => r.unregister()))).then(results))
  ]).then(statuses => {
    window.__abStorageResults = statuses;
    window.__abStorageCleared = true;
  });
})()
"""
