#!/usr/bin/env bash
set -euo pipefail
umask 077
repo=qiphon/autobackup
branch=chore/android-bootstrap
secret=ANDROID_DEBUG_KEYSTORE_BASE64
if [[ -n "${PREFIX:-}" && "$PREFIX" == */com.termux/files/usr ]]; then
  if ! command -v keytool >/dev/null || ! command -v gh >/dev/null; then
    echo "请先在 Termux 运行 pkg install gh openjdk-17"
    exit 1
  fi
fi
command -v keytool >/dev/null || { echo "需要安装 JDK。"; exit 1; }
gh auth status --hostname github.com >/dev/null || gh auth login --hostname github.com --web
existing=$(gh secret list --repo "$repo" --json name --jq '.[].name')
if grep -Fxq "$secret" <<< "$existing"; then
  echo "已存在签名密钥，未覆盖。"
else
  dir="${AUTOBACKUP_SIGNING_DIR:-$HOME/.autobackup-signing}"
  mkdir -p "$dir"
  key="$dir/android.keystore"
  if [[ ! -e "$key" ]]; then
    keytool -genkeypair -keystore "$key" -storetype JKS -storepass android -keypass android \
      -alias androiddebugkey -keyalg RSA -keysize 3072 -validity 10000 \
      -dname 'CN=AutoBackup Android Preview' -noprompt
  fi
  digest=$(keytool -exportcert -keystore "$key" -storepass android -alias androiddebugkey | sha256sum | cut -d' ' -f1)
  if ! grep -Fxq KEY_PASSWORD <<< "$existing"; then
    printf '%s' android | gh secret set KEY_PASSWORD --repo "$repo"
  fi
  if ! grep -Fxq SHA_256 <<< "$existing"; then
    printf '%s' "$digest" | gh secret set SHA_256 --repo "$repo"
  fi
  base64 < "$key" | tr -d '\r\n' | gh secret set "$secret" --repo "$repo"
  gh secret list --repo "$repo" --json name --jq '.[].name' | grep -Fx "$secret" >/dev/null || {
    echo "无法确认签名已写入，未触发构建。密钥保存在 $key"
    exit 1
  }
  echo "请将 $key 备份到安全位置，切勿分享或提交。"
fi
# The working branch can contain CI before the default branch has a workflow.
head=$(gh api "repos/$repo/commits/$branch" --jq .sha)
tree=$(gh api "repos/$repo/git/commits/$head" --jq .tree.sha)
commit=$(gh api --method POST "repos/$repo/git/commits" -f tree="$tree" -f "parents[]=$head" \
  -f message="ci: rebuild with persistent Android signing" --jq .sha)
gh api --method PATCH "repos/$repo/git/refs/heads/$branch" -f sha="$commit" -F force=false --silent
echo "已触发构建 https://github.com/$repo/actions"
