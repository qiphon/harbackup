#!/usr/bin/env bash
set -euo pipefail
tools="$ANDROID_HOME/build-tools/36.0.0"
apk=$(find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' -print -quit)
"$tools/aapt" dump badging "$apk" > "$RUNNER_TEMP/package.txt"
grep -F "package: name='$1' versionCode='$((100000 + GITHUB_RUN_NUMBER))'" "$RUNNER_TEMP/package.txt"
"$tools/apksigner" verify --print-certs "$apk" > "$RUNNER_TEMP/signer.txt"
actual=$(awk '/^Signer #1 certificate SHA-256 digest:/ {print $NF}' "$RUNNER_TEMP/signer.txt")
if [[ "${GITHUB_EVENT_NAME:-}" == pull_request ]]; then
  expected=$(keytool -exportcert -alias androiddebugkey -storepass android \
    -keystore "$HOME/.android/debug.keystore" | sha256sum | cut -d' ' -f1)
else
  expected=${AUTOBACKUP_SIGNER:?Missing verified Android certificate}
fi
[[ -n "$actual" && "$actual" == "$expected" ]] || { echo "::error::Unexpected signing certificate"; exit 1; }
echo "Android certificate SHA-256: $actual"

# Check the actual signed payload without modifying it. Dynamic symbols are
# still required by the Android loader and JNI.
bash .github/scripts/check-apk-library.sh "$apk"
