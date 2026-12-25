#!/usr/bin/env bash
# @Description 在 Linux ARM64 上交叉编译单个 macOS 架构，嵌入已构建的前端。
# @FilePath .github/scripts/cross-macos.sh
set -euo pipefail

case "$1" in
  aarch64-apple-darwin) arch=arm64 ;;
  x86_64-apple-darwin) arch=x86_64 ;;
  *) echo "Unsupported macOS target: $1" >&2; exit 1 ;;
esac
test -s dist/index.html
test "$(uname -m)" = aarch64

# 固定 Rust、Zig 和 macOS SDK 版本，容器只接收应用更新检查需要的构建信息。
image=ghcr.io/rust-cross/cargo-zigbuild@sha256:e98041d7748fa23021dc2ceabd710cf86548bdec7e934da7cc6c152f15566e69
docker run --rm --platform linux/arm64 --user "$(id -u):$(id -g)" \
  -e HOME=/tmp/home -e CARGO_HOME=/tmp/cargo -e XDG_CACHE_HOME=/tmp/cache \
  -e GITHUB_RUN_ID -e GITHUB_RUN_NUMBER -e GITHUB_REF_NAME -e GITHUB_REF_TYPE \
  -e MACOSX_DEPLOYMENT_TARGET=11.0 -e TARGET="$1" \
  -v "$PWD:/work" -w /work "$image" bash -euc '
    mkdir -p "$HOME" "$CARGO_HOME" "$XDG_CACHE_HOME"
    test -d "$SDKROOT"
    cargo zigbuild --release --locked --manifest-path src-tauri/Cargo.toml \
      --target "$TARGET" --bin autobackup --features tauri/custom-protocol
  '

binary="src-tauri/target/$1/release/autobackup"
file "$binary"
file -b "$binary" | grep -F "Mach-O 64-bit $arch executable"
install -Dm755 "$binary" "slices/autobackup-$arch"
