package com.qiphon.autobackup.permissions

import java.net.URI

// A scan must supply its own scheme. Never turn arbitrary QR text into a URL.
internal fun browserQrAddress(contents: String?): String? {
    val text = contents?.trim() ?: return null
    val url = try { URI(text) } catch (_: java.net.URISyntaxException) { return null }
    val scheme = url.scheme?.lowercase() ?: return null
    val host = url.host?.lowercase()?.trimEnd('.') ?: return null
    if (scheme !in setOf("http", "https") || host.isEmpty() || url.userInfo != null ||
        url.port > 65535 || host in setOf("tauri.localhost", "ipc.localhost", "asset.localhost") ||
        (url.port == 1420 && host in setOf("localhost", "127.0.0.1", "[::1]"))) return null
    return scheme + text.substring(scheme.length)
}

// Inspect only the last path component. Preserve the original signed URL for the GET.
internal fun directDownloadName(address: String, mainFrame: Boolean = true, method: String = "GET"): String? {
    if (!mainFrame || !method.equals("GET", ignoreCase = true)) return null
    val url = browserQrAddress(address) ?: return null
    val uri = URI(url)
    if (uri.scheme == "https" && uri.port in setOf(-1, 443)) {
        val direct = uri.host.equals("github.com", true) &&
            Regex("""/[\w.-]+/[\w.-]+/actions/runs/\d+/artifacts/\d+""").matches(uri.rawPath)
        val mirror = uri.host.equals("nightly.link", true) &&
            Regex("""/[\w.-]+/[\w.-]+/actions/artifacts/\d+\.zip""").matches(uri.rawPath)
        if (direct || mirror) {
            val label = uri.fragment?.substringAfter("&name=", "")
            if (label != null && label.endsWith(".zip") && label.none { it == '/' || it == '\\' || it.isISOControl() }) return label
            if (direct) return "artifact-${uri.rawPath.substringAfterLast('/')}.zip"
        }
    }
    val segment = uri.rawPath.substringAfterLast('/')
    val name = URI("https://download.invalid/$segment").path.removePrefix("/")
    if (name.isBlank() || name.any { it == '/' || it == '\\' || it.isISOControl() }) return null
    // Keep the stable Release URL for retry, including assets without an extension.
    if (uri.host.equals("github.com", ignoreCase = true) && uri.scheme == "https" &&
        Regex("""/[^/]+/[^/]+/releases/(?:download/[^/]+|latest/download)/[^/]+""").matches(uri.rawPath) &&
        name !in setOf(".", "..")) return name
    return name.takeIf { it.substringAfterLast('.', "").lowercase() in
        setOf("torrent", "apk", "apks", "xapk", "aab", "zip", "7z", "rar", "gz", "xz", "dmg", "msi", "exe", "deb", "rpm") }
}
