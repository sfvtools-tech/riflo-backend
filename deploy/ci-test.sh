#!/usr/bin/env bash
set -euo pipefail
: "${FIREBASE_AUTH_EMULATOR_HOST:?}" "${FIRESTORE_EMULATOR_HOST:?}" "${FIREBASE_STORAGE_EMULATOR_HOST:?}"
: "${FFMPEG_PATH:?}" "${FFPROBE_PATH:?}" "${YT_DLP_PATH:?}" "${PRODUCER_HEADLESS_SHELL_PATH:?}"
[[ -x $FFMPEG_PATH && -x $FFPROBE_PATH && -x $YT_DLP_PATH && -x $PRODUCER_HEADLESS_SHELL_PATH ]]
log=$(mktemp) serial_log=$(mktemp)
trap 'rm -f "$log" "$serial_log"' EXIT
# Test files run in parallel; each emulator test file uses its own demo project (test/helpers/emulator.ts).
# Files marked "// ci: serial" race Firestore transactions on purpose and run one at a time afterwards.
# A hung test fails after 60s instead of holding the job. Node 24 no longer kills a file's process at that
# timeout, so --test-force-exit ends each file once its tests finish: a handle left open by a timed-out
# test cannot keep the run alive. Test paths contain no spaces.
node --import tsx --test --test-reporter=tap --test-timeout=60000 --test-force-exit $(grep -L '^// ci: serial' test/*/*.test.ts) | tee "$log"
node --import tsx --test --test-reporter=tap --test-timeout=60000 --test-force-exit --test-concurrency=1 $(grep -l '^// ci: serial' test/*/*.test.ts) | tee "$serial_log"
grep -qx '# skipped 0' "$log" && grep -qx '# skipped 0' "$serial_log"
