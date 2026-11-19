#!/usr/bin/env bash
# Preflight + run wrapper for the 7dayreport systemd timer / cron entry.
#
# Node can fail to start at all — e.g. a package upgrade swapped
# libsimdjson.so.36 for .so.37 and left nodejs linked against the old soname.
# A check inside snapshot.js cannot report that, because Node never runs. This
# wrapper runs first: it retries the preflight briefly (a package transaction
# or keyring unlock can be mid-flight), records an actionable one-liner when
# Node still cannot start, and otherwise execs the logger unchanged.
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

mkdir -p "$DIR/data"

err=""
attempt=1
while [ "$attempt" -le "$ATTEMPTS" ]; do
  if out="$("$NODE" --version 2>&1)"; then
    # Node starts: clear any marker left by an earlier broken run and go.
    rm -f "$FAILURE_FILE"
    exec "$NODE" "$SNAPSHOT" --quiet
  fi

  # execFile-style output is usually one line; keep the marker single-line.
  err="${out//$'\n'/ | }"
  if [ "$attempt" -lt "$ATTEMPTS" ]; then
    sleep "$DELAY"
  fi
  attempt=$((attempt + 1))
done

case "$err" in
  *"cannot open shared object file"* | *"error while loading shared libraries"*)
    hint="Node cannot start: a system library it links against is missing or changed (package ABI mismatch): $err — reinstall the nodejs package (e.g. sudo pacman -S nodejs) and retry"
    ;;
  *"No such file or directory"*)
    hint="Node not found at $NODE: $err — install nodejs or set SEVEN_DAY_NODE to a working binary"
    ;;
  *)
    hint="Node failed its startup preflight ($NODE --version): ${err:-no output}"
    ;;
esac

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
