#!/usr/bin/env bash
set -euo pipefail
: "${FIREBASE_AUTH_EMULATOR_HOST:?}" "${FIRESTORE_EMULATOR_HOST:?}" "${FIREBASE_STORAGE_EMULATOR_HOST:?}"
: "${FFMPEG_PATH:?}" "${FFPROBE_PATH:?}" "${YT_DLP_PATH:?}"
[[ -x $FFMPEG_PATH && -x $FFPROBE_PATH && -x $YT_DLP_PATH ]]
log=$(mktemp) emulator_log=$(mktemp)
trap 'rm -f "$log" "$emulator_log"' EXIT
# Emulator tests share one Firebase project, so those files run one at a time; every other file runs in parallel.
# A hung test fails after 60s instead of holding the job.
# Test paths contain no spaces, so the unquoted lists split safely.
node --import tsx --test --test-reporter=tap --test-timeout=60000 $(grep -LE 'EMULATOR_HOST' test/*/*.test.ts) | tee "$log"
node --import tsx --test --test-reporter=tap --test-timeout=60000 --test-concurrency=1 $(grep -lE 'EMULATOR_HOST' test/*/*.test.ts) | tee "$emulator_log"
grep -qx '# skipped 0' "$log" && grep -qx '# skipped 0' "$emulator_log"
