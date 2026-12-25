package com.qiphon.autobackup.permissions

fun main() {
    val url = "https://github.com/qiphon/autobackup/releases/download/v1.2-3/autobackup-android-arm64-debug.apk"
    val fast = dlghtNodes[0] + "/" + url
    val second = dlghtNodes[1] + "/" + url
    val routes = UpdateRoutes.select(url, "") {
        when (it) {
            fast -> Unit
            second -> Thread.sleep(80)
            else -> error("invalid range")
        }
    }
    check(routes.current == fast)
    routes.failed(fast)
    routes.failed(fast)
    check(routes.current == second)
    routes.failed(second)
    check(routes.current == url)
    check(UpdateRoutes.select(url, "") { error("offline") }.current == url)
    check(UpdateRoutes.select(url, "") { if (it != url) error("offline") }.current == url)
    check(runCatching { UpdateRoutes.select(url + "?token=secret", "") {} }.isFailure)
    println("Update route tests passed")
}
