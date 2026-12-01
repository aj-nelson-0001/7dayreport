#!/usr/bin/env bash
# Preflight + run wrapper for the 7dayreport systemd timer / cron entry.
#
# Two failure modes stay invisible to a check inside snapshot.js:
#
#   1. Node never runs at all — e.g. a package upgrade swapped
#      libsimdjson.so.36 for .so.37 and left nodejs linked against the old
#      soname.
#   2. Node runs but cannot read the token: the boot catch-up run can fire
#      before gnome-keyring has registered org.freedesktop.secrets on the
#      session bus, or while the login keyring is still locked.
#
# This wrapper covers both. It retries the Node preflight briefly, waits for the
# Secret Service to appear, keeps retrying a keychain failure until the login
# unlocks the keyring, and records one actionable line for whatever still fails
# — so `--health` and the OnFailure notifier see it instead of a silent gap in
# the history.
#
#   ./logger-run.sh                 # what ExecStart calls
#   SEVEN_DAY_NODE=/path/to/node ./logger-run.sh
#
set -u

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="${SEVEN_DAY_NODE:-/usr/bin/node}"
SNAPSHOT="$DIR/snapshot.js"
FAILURE_FILE="$DIR/data/logger-last-failure.txt"
# Append-only record so the dashboard can show incidents after a later run
# has cleared the current marker above. Capped to keep the file small.
HISTORY_FILE="$DIR/data/logger-failures.tsv"
HISTORY_LIMIT="${SEVEN_DAY_FAILURE_HISTORY_LIMIT:-20}"
ATTEMPTS="${SEVEN_DAY_PREFLIGHT_ATTEMPTS:-3}"
DELAY="${SEVEN_DAY_PREFLIGHT_DELAY_SECONDS:-2}"
# A boot catch-up run can beat the desktop session to the bus; the keyring is
# normally there within a few seconds of login.
KEYRING_WAIT="${SEVEN_DAY_KEYRING_WAIT_SECONDS:-60}"
KEYRING_POLL="${SEVEN_DAY_KEYRING_POLL_SECONDS:-5}"
# snapshot.js already retries the keychain read 4x. These are the outer retries
# for a keyring that unlocks later than that — and it does: the login keyring is
# only unlocked by the graphical login, which can be tens of minutes after the
# boot catch-up run (30 min on 2026-11-30, which lost that whole day). So the
# retry is bounded by time, not by a count.
KEYCHAIN_WINDOW="${SEVEN_DAY_KEYCHAIN_RETRY_SECONDS:-2700}"
SNAPSHOT_DELAY="${SEVEN_DAY_SNAPSHOT_DELAY_SECONDS:-60}"

mkdir -p "$DIR/data"

# execFile-style output is usually one line; keep every marker single-line.
one_line() { printf '%s' "${1//$'\n'/ | }"; }

# A keychain failure prints one retry line per attempt before the real error.
# The marker (and the notification it feeds) is one line, so keep Node's own
# summary when there is one and the last useful line otherwise.
final_line() {
  local out="$1" line
  line="$(printf '%s\n' "$out" | grep -F 'snapshot failed:' | tail -n 1)"
  [ -n "$line" ] || line="$(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -n 1)"
  [ -n "$line" ] || line="$out"
  one_line "$line"
}

# ready | missing | unknown — probing must never be the reason a run blocks.
secret_service_state() {
  command -v busctl >/dev/null 2>&1 || { echo unknown; return; }
  local listing
  if ! listing="$(busctl --user --no-pager --no-legend list 2>/dev/null)"; then
    echo unknown # no session bus to inspect: let the run report it instead
    return
  fi
  case "$listing" in
    *org.freedesktop.secrets*) echo ready ;;
    *) echo missing ;;
  esac
}

# Give the login keyring its chance to reach the bus before Node asks for the
# token. Returns 1 when it is still absent after KEYRING_WAIT seconds.
wait_for_secret_service() {
  local deadline=$((SECONDS + KEYRING_WAIT))
  while :; do
    [ "$(secret_service_state)" = "missing" ] || return 0
    [ "$SECONDS" -ge "$deadline" ] && return 1
    sleep "$KEYRING_POLL"
  done
}

record_failure() {
  local hint="$1" at
  at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '%s\t%s\n' "$at" "$hint" >"$FAILURE_FILE"
  printf '%s\t%s\n' "$at" "$hint" >>"$HISTORY_FILE"
  # One line per UTC day, keeping that day's last message: the timer's retries on
  # a broken day would otherwise fill the file and hide the days before it.
  awk -F '\t' '{ line[NR] = $0; day[NR] = substr($1, 1, 10) }
    END { for (i = 1; i <= NR; i++) last[day[i]] = i
          for (i = 1; i <= NR; i++) if (last[day[i]] == i) print line[i] }' \
    "$HISTORY_FILE" | tail -n "$HISTORY_LIMIT" >"$HISTORY_FILE.tmp" && mv "$HISTORY_FILE.tmp" "$HISTORY_FILE"
  echo "7dayreport logger: $hint" >&2
  echo "7dayreport logger: recorded $FAILURE_FILE; \`node snapshot.js --health\` will report it" >&2
  exit 1
}

node_hint() {
  local err="$1"
  case "$err" in
    *"cannot open shared object file"* | *"error while loading shared libraries"*)
      echo "Node cannot start: a system library it links against is missing or changed (package ABI mismatch): $err — reinstall the nodejs package (e.g. sudo pacman -S nodejs) and retry"
      ;;
    *"No such file or directory"*)
      echo "Node not found at $NODE: $err — install nodejs or set SEVEN_DAY_NODE to a working binary"
      ;;
    *)
      echo "Node failed its startup preflight ($NODE --version): ${err:-no output}"
      ;;
  esac
}

snapshot_hint() {
  local err="$1" window="${2:-0}"
  # Node prefixes its own summary; the hint already says it failed.
  local detail="${err#snapshot failed: }"
  case "$err" in
    *"Could not read token from keychain"* | *"keychain lookup failed"* | \
      *"Cannot autolaunch D-Bus"* | *"org.freedesktop.secrets"*)
      # On a give-up the window is spent, so say so: the attempt count alone reads
      # like an arbitrary cap instead of a deadline the login never met. The
      # detail is dropped there (the journal still has the raw output) so the
      # marker, which becomes the notification body, stays one short sentence.
      if [ "$window" -gt 0 ] 2>/dev/null; then
        echo "Snapshot failed: the login keyring was locked (or not yet on the session bus) for the whole ${window}s retry window — unlock it, then re-run \`node snapshot.js\`"
      else
        echo "Snapshot failed: the login keyring was locked or not yet on the session bus ($detail) — unlock the keyring, then re-run \`node snapshot.js\`"
      fi
      ;;
    *401* | *"unauthori"* | *"invalid token"* | *"invalid_client"*)
      echo "Snapshot failed: the Freebuff token was rejected ($detail) — sign in again with the freebuff CLI, then re-run \`node snapshot.js\`"
      ;;
    *)
      echo "Snapshot failed ($detail) — see: journalctl --user -u 7dayreport-log.service -n 40"
      ;;
  esac
}

node_error=""
node_ready=0
attempt=1
while [ "$attempt" -le "$ATTEMPTS" ]; do
  if out="$("$NODE" --version 2>&1)"; then
    node_ready=1
    break
  fi
  node_error="$(one_line "$out")"
  if [ "$attempt" -lt "$ATTEMPTS" ]; then
    sleep "$DELAY"
  fi
  attempt=$((attempt + 1))
done

if [ "$node_ready" -ne 1 ]; then
  record_failure "$(node_hint "$node_error")"
fi

if ! wait_for_secret_service; then
  echo "7dayreport logger: org.freedesktop.secrets is still missing from the session bus after ${KEYRING_WAIT}s; running the snapshot anyway" >&2
fi

attempt=0
deadline=$((SECONDS + KEYCHAIN_WINDOW))
while :; do
  attempt=$((attempt + 1))
  if out="$("$NODE" "$SNAPSHOT" --quiet 2>&1)"; then
    # Node starts and the snapshot landed: clear any marker from an earlier run.
    rm -f "$FAILURE_FILE"
    exit 0
  fi

  # Keep the full output in the journal; the marker carries one line.
  [ -n "$out" ] && printf '%s\n' "$out" >&2
  err="$(final_line "$out")"

  # Only a keychain/Secret Service failure is worth waiting out: the keyring is
  # unlocked by the login, which the boot catch-up can beat by minutes. Anything
  # else is recorded now.
  case "$err" in
    *"Could not read token from keychain"* | *"keychain lookup failed"* | \
      *"Cannot autolaunch D-Bus"* | *"org.freedesktop.secrets"*) ;;
    *) record_failure "$(snapshot_hint "$err")" ;;
  esac

  if [ "$SECONDS" -ge "$deadline" ]; then
    # The day is lost: write it up as a documented gap (source "missed-run")
    # so --health and both dashboards show an explained missed day instead of
    # an unexplained hole. A later run that captures the day replaces the row.
    gap_reason="No snapshot: the login keyring was locked, or not yet on the session bus, for the whole ${KEYCHAIN_WINDOW}s retry window, so the run gave up (last error: $err)."
    if gap_out="$("$NODE" "$SNAPSHOT" --missed --reason "$gap_reason" --evidence "journalctl --user -u 7dayreport-log.service" 2>&1)"; then
      # `gap_out` already says the day is explained; no second clause for it.
      record_failure "$(snapshot_hint "$err" "$KEYCHAIN_WINDOW") — $(one_line "$gap_out")"
    fi
    record_failure "$(snapshot_hint "$err" "$KEYCHAIN_WINDOW") — the day could not be written up as a documented gap: $(one_line "$gap_out")"
  fi
  echo "7dayreport logger: keychain unavailable (attempt ${attempt}), retrying in ${SNAPSHOT_DELAY}s (for up to ${KEYCHAIN_WINDOW}s after start)" >&2
  wait_for_secret_service || true
  sleep "$SNAPSHOT_DELAY"
done
