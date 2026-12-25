#!/bin/bash
# Invoked by install_update only after the downloaded ZIP passes SHA-256.
set -eu
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
umask 077
archive=$1
exe=$2
pid=$3
fail() { echo "$1" >&2; exit 1; }
case "$exe" in
  *.app/Contents/MacOS/*) app=${exe%/Contents/MacOS/*} ;;
  *) fail "请先将 AutoBackup 安装到应用程序目录。" ;;
esac
case "$app" in
  /Volumes/*|*/AppTranslocation/*) fail "请先将 AutoBackup 拖到应用程序目录并从那里启动。" ;;
esac
parent=${app%/*}
work=$(mktemp -d "$parent/.autobackup-update.XXXXXXXX") || fail "安装目录不可写，请检查权限或将应用移至个人应用程序目录。"
new="$work/unpacked/AutoBackup.app"
old="$work/previous.app"
cleanup() {
  if [ -d "$old" ]; then
    [ -e "$app" ] || mv "$old" "$app" || true
    return 0
  fi
  rm -rf "$work"
}
trap cleanup EXIT
mkdir "$work/unpacked"
ditto -x -k "$archive" "$work/unpacked" || fail "解压新版失败，请检查磁盘空间。"
[ -d "$new" ] && [ ! -L "$new" ] || fail "更新包缺少 AutoBackup.app。"
identifier() { /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist"; }
for bundle in "$app" "$new"; do
  [ "$(identifier "$bundle")" = com.qiphon.autobackup ] || fail "应用标识不匹配，已取消升级。"
done
binary=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$new/Contents/Info.plist")
[ "$binary" = "${exe##*/}" ] && [ -x "$new/Contents/MacOS/$binary" ] || fail "新版应用程序不完整。"
team() { codesign -dv --verbose=4 "$1" 2>&1 | sed -n 's/^TeamIdentifier=//p'; }
current=$(team "$app")
if [ -n "$current" ] && [ "$current" != 'not set' ]; then
  [ "$(team "$new")" = "$current" ] || fail "新版签名团队不匹配。"
fi
codesign --verify --deep --strict --all-architectures "$new" || fail "新版应用签名校验失败。"
mv "$app" "$old" || fail "无法替换当前应用，请检查应用程序目录权限。"
mv "$new" "$app" || fail "安装失败，正在恢复旧版。"
# Return to Tauri before waiting for its graceful exit. Launch by path, not bundle ID.
(
  trap '' HUP
  # Slow shutdown must not silently cancel the relaunch.
  while kill -0 "$pid" 2>/dev/null; do
    sleep 0.2
  done
  if open -n "$app"; then
    rm -rf "$work"
  else
    mv "$app" "$new" && mv "$old" "$app" && open -n "$app" && rm -rf "$work"
  fi
) </dev/null >/dev/null 2>&1 &
trap - EXIT
