package com.qiphon.autobackup.permissions

fun main() {
    for (enabled in listOf(false, true)) {
        check(uploadNetworkAllowed(true, false, enabled))
        check(!uploadNetworkAllowed(false, false, enabled))
        check(uploadNetworkAllowed(false, true, enabled) == enabled)
        check(uploadNetworkAllowed(true, true, enabled) == enabled)
    }
}
