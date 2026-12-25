#!/usr/bin/env bash
set -euo pipefail
if [[ -z "${PREVIEW_KEY:-}" ]]; then
  echo "::error::Missing ANDROID_DEBUG_KEYSTORE_BASE64. Run bash scripts/setup-android-signing.sh with repository Secrets access."
  exit 1
fi
: "${KEY_PASSWORD:?Missing KEY_PASSWORD}"
expected=$(bash .github/scripts/android-fingerprint.sh)
umask 077
mkdir -p "$HOME/.android"
key=$(mktemp "$HOME/.android/signing.XXXXXX")
trap 'rm -f "$key"' EXIT
printf '%s' "$PREVIEW_KEY" | base64 --decode > "$key"
cert=$(keytool -exportcert -alias androiddebugkey -storepass:env KEY_PASSWORD -keystore "$key" | sha256sum | cut -d' ' -f1)
[[ "$cert" == "$expected" ]] || { echo "::error::Keystore certificate differs from SHA_256"; exit 1; }
mv "$key" "$HOME/.android/debug.keystore"
echo "AUTOBACKUP_SIGNER=$cert" >> "$GITHUB_ENV"
