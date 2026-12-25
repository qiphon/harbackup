#!/usr/bin/env bash
# @Description 在 Linux ARM64 上为 iOS 真机或模拟器编译含前端资源的 Rust 静态库。
# @FilePath .github/scripts/cross-ios.sh
set -euo pipefail

target="${1:-}"
case "$target" in
  aarch64-apple-ios) platform=ios ;;
  aarch64-apple-ios-sim) platform=iossimulator ;;
  *) echo "Expected aarch64-apple-ios or aarch64-apple-ios-sim" >&2; exit 1 ;;
esac
test "$(uname -s -m)" = "Linux aarch64"
test -s dist/index.html

# 只取 Zig 的 Darwin C 头文件供 SQLite 等依赖使用。Apple 框架和 Swift 留到 Xcode 链接。
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
wheel=ziglang-0.15.2-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.musllinux_1_1_aarch64.whl
curl -fsSL --retry 3 -o "$work/zig.whl" "https://files.pythonhosted.org/packages/53/7d/8c277208250ffa72f12a10f52dfc1d45850f08244093065b40c5f4628260/$wheel"
echo "edc0aa60ec964a4cf462d40f68d7de242ddf37fd9a80f2afaee6397059463230  $work/zig.whl" | sha256sum -c -
headers=ziglang/lib/libc/include/any-macos-any
unzip -q "$work/zig.whl" "$headers/*" -d "$work"
export SDKROOT="$work/sysroot"
IPHONEOS_DEPLOYMENT_TARGET="$(jq -er '.bundle.iOS.minimumSystemVersion // "15.0"' src-tauri/tauri.conf.json)"
export IPHONEOS_DEPLOYMENT_TARGET
mkdir -p "$SDKROOT/usr"
ln -s "$work/$headers" "$SDKROOT/usr/include"
# aws-lc-sys 需要 Mach 时钟和 CommonCrypto 的函数声明，实际实现由 iOS 系统提供。
include="$SDKROOT/usr/include"
mkdir -p "$include/CoreServices" "$include/CommonCrypto"
echo '#include <mach/mach_time.h>' > "$include/CoreServices/CoreServices.h"
cat > "$include/CommonCrypto/CommonRandom.h" <<'HEADER'
#pragma once
#include <stdint.h>
#include <stddef.h>
enum { kCCSuccess = 0 };
extern int32_t CCRandomGenerateBytes(void *, size_t);
HEADER
export TARGET_CC=clang TARGET_CXX=clang++ TARGET_AR=llvm-ar TARGET_RANLIB=llvm-ranlib

cargo rustc --locked --release --lib --crate-type staticlib --manifest-path src-tauri/Cargo.toml \
  --target "$target" --features tauri/custom-protocol -- --print "native-static-libs=$work/native-libs.txt"

out="$work/ios-core-$target"
mkdir -p "$out"
echo "$IPHONEOS_DEPLOYMENT_TARGET" > "$out/minimum-version.txt"
lib=libautobackup_lib.a
cp "src-tauri/target/$target/release/$lib" "$out/"
test -s "$work/native-libs.txt"
cp "$work/native-libs.txt" "$out/"
# 两种目标的 CPU 都是 ARM64，另查主对象的 Mach-O 平台，避免真机和模拟器混用。
llvm-ar t "$out/$lib" > "$work/members"
object="$(grep -m1 '^autobackup_lib.*\.rcgu\.o$' "$work/members")"
llvm-ar p "$out/$lib" "$object" > "$work/core.o"
llvm-objdump --macho --private-headers "$work/core.o" | grep -E "platform +$platform$"
llvm-nm --no-llvm-bc --defined-only --extern-only "$out/$lib" > "$work/symbols"
grep -E ' T _start_app$' "$work/symbols"

# 保留与 Cargo.lock 对应的 Swift 插件源码，封包机无需安装 Rust 或重建前端。
cargo metadata --locked --format-version 1 --filter-platform "$target" \
  --manifest-path src-tauri/Cargo.toml > "$work/deps.json"
crate_dir() {
  dirname "$(jq -er --arg name "$1" '.packages[] | select(.name == $name) | .manifest_path' "$work/deps.json")"
}
mkdir -p "$out/Tauri"
cp -R "$(crate_dir tauri)/mobile/ios-api/Sources/Tauri/." "$out/Tauri/"
mkdir -p "$out/OpenerPlugin"
cp -R "$(crate_dir tauri-plugin-opener)/ios/Sources/." "$out/OpenerPlugin/"
mkdir -p "$out/PermissionsPlugin"
cp -R crates/mobile-permissions/ios/Sources/. "$out/PermissionsPlugin/"

# swift-rs 发布到 crates.io 时省略了 Swift 源码，按相同版本的源提交补齐。
test "$(jq -er '.packages[] | select(.name == "swift-rs") | .version' "$work/deps.json")" = 1.0.9
revision=207e4bfe5d36fdd0cc08f28d1849ff94ac7e24b8
curl -fsSL --retry 3 -o "$work/swift-rs.tgz" "https://codeload.github.com/Brendonovich/swift-rs/tar.gz/$revision"
echo "bd8361d2fa16f962c717580b64bd8190a2f38392dd912cfc0f13b00d8da5789a  $work/swift-rs.tgz" | sha256sum -c -
mkdir -p "$out/SwiftRs"
tar -xzf "$work/swift-rs.tgz" -C "$out/SwiftRs" --strip-components=2 "swift-rs-$revision/src-swift"
mkdir -p target/ios-cross
rm -rf "target/ios-cross/ios-core-$target"
mv "$out" target/ios-cross/
