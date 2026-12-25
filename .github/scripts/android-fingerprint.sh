#!/usr/bin/env bash
set -euo pipefail
digest=$(printf '%s' "${SHA_256:-}" | tr -d '[:space:]:' | tr A-F a-f)
[[ "$digest" =~ ^[a-f0-9]{64}$ ]] || { echo "::error::Missing or invalid SHA_256" >&2; exit 1; }
echo "$digest"
