package com.qiphon.autobackup.permissions

internal fun uploadNetworkAllowed(wifi: Boolean, cellular: Boolean, allowMobile: Boolean): Boolean =
    if (cellular) allowMobile else wifi
