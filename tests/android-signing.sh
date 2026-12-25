#!/usr/bin/env bash
set -euo pipefail
export HOME
HOME=$(mktemp -d)
trap 'rm -rf "$HOME"' EXIT
export GITHUB_ENV="$HOME/env" KEY_PASSWORD=test-password
keytool -genkeypair -keystore "$HOME/test.jks" -alias androiddebugkey -storepass:env KEY_PASSWORD -keypass:env KEY_PASSWORD -keyalg RSA -dname CN=test -noprompt
export PREVIEW_KEY SHA_256
PREVIEW_KEY=$(base64 < "$HOME/test.jks")
digest=$(keytool -exportcert -alias androiddebugkey -keystore "$HOME/test.jks" -storepass:env KEY_PASSWORD | sha256sum | cut -d' ' -f1)
SHA_256=$(echo "$digest" | tr a-f A-F | sed 's/../&:/g;s/:$//')
script=.github/scripts/restore-android-signing.sh
for invalid in KEY_PASSWORD=wrong-password SHA_256= SHA_256="$(printf '%064d' 0)" PREVIEW_KEY=; do
  if env "$invalid" bash "$script" >/dev/null 2>&1; then exit 1; fi
  test ! -e "$GITHUB_ENV"
  test ! -e "$HOME/.android/debug.keystore"
done
bash "$script"
grep -Fxq "AUTOBACKUP_SIGNER=$digest" "$GITHUB_ENV"
cmp "$HOME/test.jks" "$HOME/.android/debug.keystore"
