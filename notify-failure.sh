#!/usr/bin/env bash
# Desktop notification for a failed logger run.
#
# systemd calls this through 7dayreport-log.service's
# `OnFailure=7dayreport-log-failure.service`, so it only runs when
# logger-run.sh exits non-zero. It reads the same one-line marker `--health`
# reports and sends it as a critical notification; when notify-send is missing
# or the session bus is unreachable it falls back to the journal. A failure
# triggered by the boot catch-up run fires before Cinnamon has registered
# `org.freedesktop.Notifications`, so the notifier is retried briefly before
# falling back. A notifier that is not installed is not retried.
#
#   ./notify-failure.sh                       # what the OnFailure unit runs
#   ./notify-failure.sh --print               # show the text, send nothing
#   SEVEN_DAY_NOTIFY_BIN=/path/to/notifier ./notify-failure.sh
#
set -u

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
FAILURE_FILE="$DIR/data/logger-last-failure.txt"
NOTIFY_BIN="${SEVEN_DAY_NOTIFY_BIN:-$(command -v notify-send || true)}"
ATTEMPTS="${SEVEN_DAY_NOTIFY_ATTEMPTS:-6}"
DELAY="${SEVEN_DAY_NOTIFY_DELAY_SECONDS:-2}"

title="Freebuff 7-day logger failed"
message="$(cut -f2- "$FAILURE_FILE" 2>/dev/null || true)"
if [ -z "$message" ]; then
  message="logger exited non-zero without a preflight marker — see: journalctl --user -u 7dayreport-log.service -n 40"
fi

if [ "${1:-}" = "--print" ]; then
  printf '%s: %s\n' "$title" "$message"
  exit 0
fi

if [ -n "$NOTIFY_BIN" ] && command -v "$NOTIFY_BIN" >/dev/null 2>&1; then
  attempt=1
  while [ "$attempt" -le "$ATTEMPTS" ]; do
    # Only the final attempt may write to stderr: a transient boot-time miss
    # that the retry then covers must not look like a logged failure.
    if [ "$attempt" -eq "$ATTEMPTS" ]; then
      "$NOTIFY_BIN" -u critical -a freebuff "$title" "$message" && exit 0
    else
      "$NOTIFY_BIN" -u critical -a freebuff "$title" "$message" 2>/dev/null && exit 0
      sleep "$DELAY"
    fi
    attempt=$((attempt + 1))
  done
fi

# No notifier (e.g. a TTY-less boot): the unit journal is the record.
printf '%s: %s\n' "$title" "$message" >&2
exit 0
