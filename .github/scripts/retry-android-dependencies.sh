#!/usr/bin/env bash
set -euo pipefail

# Only wrap build/dependency preparation. Run the test suite once, separately.
log="$RUNNER_TEMP/android-dependencies.log"
for attempt in 1 2 3; do
  if "$@" 2>&1 | tee "$log"; then
    exit 0
  else
    status=$?
  fi
  if [[ "$attempt" == 3 ]] || ! grep -Eq 'Received status code (429|500|502|503|504)|Read timed out|Connect timed out|Connection reset' "$log"; then
    exit "$status"
  fi
  sleep "$((attempt * 30))"
done
