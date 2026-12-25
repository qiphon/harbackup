#!/bin/bash
# Exercise the real installer with fake macOS tools and disposable bundles.
set -eu
script="$PWD/src-tauri/src/macos-update.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export root
cd "$root"
mkdir -p "Apps With Spaces" bin
app="$root/Apps With Spaces/AutoBackup.app"
exe="$app/Contents/MacOS/autobackup"
mkdir -p "${exe%/*}"
echo old > "$exe"
cat > bin/mock <<'MOCK'
#!/bin/bash
set -eu
case "${0##*/}" in
  hdiutil) touch "$root/mount-attempt"; exit 1 ;;
  ditto)
    [[ $# = 4 && "$1" = -x && "$2" = -k && "$3" = "update file.app.zip" ]] || exit 1
    [[ "${BAD_ZIP:-0}" = 0 ]] || exit 1
    dest="$4/AutoBackup.app/Contents/MacOS"
    mkdir -p "$dest"
    echo new > "$dest/autobackup"
    chmod +x "$dest/autobackup" ;;
  PlistBuddy)
    if [[ "$2" = *Executable ]]; then echo autobackup
    elif [[ "$3" = *update.* ]]; then echo "${IDENTITY:-com.qiphon.autobackup}"
    else echo com.qiphon.autobackup; fi ;;
  codesign) if [[ "$1" = --verify ]]; then exit "${BAD_SIGNATURE:-0}"; fi ;;
  open)
    [[ $# = 2 && "$1" = -n && "$2" = "$root/Apps With Spaces/AutoBackup.app" ]] || exit 1
    if [[ "${REJECT_NEW:-0}" = 1 ]] && grep -q new "$2/Contents/MacOS/autobackup"; then exit 1; fi
    cat "$2/Contents/MacOS/autobackup" > "$root/launched" ;;
esac
MOCK
chmod +x bin/mock
for tool in hdiutil ditto PlistBuddy codesign open; do ln -s mock "bin/$tool"; done
sed -e 's|^export PATH=|export PATH="$root/bin":|' -e 's|/usr/libexec/PlistBuddy|PlistBuddy|g' "$script" > install
for bad in BAD_ZIP=1 IDENTITY=other BAD_SIGNATURE=1; do
  if env "$bad" bash install "update file.app.zip" "$exe" 99999999 2>error; then exit 1; fi
  case "$bad" in
    BAD_ZIP=*) grep -q '解压新版失败' error ;;
    IDENTITY=*) grep -q '应用标识不匹配' error ;;
    BAD_SIGNATURE=*) grep -q '新版应用签名校验失败' error ;;
  esac
  grep -q old "$exe"
  test ! -f launched
done
for expected in old new; do
  rm -f launched
  if [ "$expected" = old ]; then export REJECT_NEW=1; else unset REJECT_NEW; fi
  bash install "update file.app.zip" "$exe" 99999999
  for ((i=0; i<100; i++)); do
    if [ -s launched ]; then break; fi
    sleep 0.05
  done
  grep -q "$expected" launched
  grep -q "$expected" "$exe"
done
test ! -e mount-attempt
