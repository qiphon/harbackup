#!/usr/bin/env bash
set -euo pipefail
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
unzip -p "$1" lib/arm64-v8a/libautobackup_lib.so > "$dir/app.so"
readelf -SW "$dir/app.so" > "$dir/sections"
if grep -Eq '[[:space:]]\.(z?debug_[^[:space:]]*|symtab|strtab)[[:space:]]' "$dir/sections"; then
  echo "::error::Android APK still contains Rust debug data or static symbols"
  exit 1
fi
grep -Eq '[[:space:]]\.dynsym[[:space:]]' "$dir/sections"
echo "APK bytes: $(stat -c %s "$1"), native library bytes: $(stat -c %s "$dir/app.so")"
