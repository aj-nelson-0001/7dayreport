# 7dayreport

A dashboard that summarises Freebuff activity over the past 7 days. Zero npm
dependencies — Node's built-in `http` + `fetch` (Node ≥ 18).

## The data honesty note (read this first)

The Freebuff API exposes **no per-day history endpoint** — only two live
snapshots (`/session`, `/streak`). So a day-by-day spend breakdown cannot be
back-filled for the past.

What *can* be derived truthfully:

- **Days active** — from the current streak. Your streak run proves every day
  within the streak window was active, so the last 7 days show correctly as
  active even before any logging.
- **Streak bonus earned** — `days active × daily bonus`.
- **Rolling free-window usage** — the live `day / week / month` aggregates.
- **Current position** — balance, daily pool, wallet, model prices.

**Per-day spend/balance numbers only appear for days that were logged** — they
are `null` for unlogged days, never invented. Run the daily logger (below) and
those cells fill with real figures as history accumulates; after a week every
day in the window has real numbers.

## Usage

```bash
node server.js            # dashboard at http://127.0.0.1:4177
PORT=8080 node server.js  # custom port
node server.js --print    # 7-day report as text to stdout, then exit
node snapshot.js          # capture today's snapshot into data/history.jsonl
                          # (also records a compact projects row into
                          #  data/projects-history.jsonl)
node snapshot.js --quiet  # same, silent
node snapshot.js --health # check logger health (node, auth/API, freshness,
                          # 7-day coverage, last failed run); exit 1 on
                          # API failure, stale history or a recent ABI failure
node snapshot.js --health --json  # same checks, machine-readable output
node snapshot.js --missed --reason "..."  # write today up as a documented gap
                          # (source "missed-run": no session, no numbers); called
                          # by logger-run.sh when its keychain window expires
node backfill-streak.js   # fill days the logger missed with streak-derived rows
                          # (activity + streak only — never spend/balance)
node export-projects.js  # write public/projects.html — a static snapshot of
                          # the project list (served at /projects.html)
node export-projects.js --snapshot  # only what moved since the newest snapshot
node projects-moved.js   # print that movement from the exported projects.json
./7dayreport.sh          # one-shot: snapshot today, start the server if
                          # it isn't running, open the dashboard
```

npm shortcuts: `npm start`, `npm run log`, `npm run print`; `npm test` runs
the wrapper, notifier and export tests with Node's built-in runner.

## Build real history (the point of the project)

Run `snapshot.js` once a day. It **upserts by calendar day**, so re-running
never duplicates a row — one snapshot per day. The same run also records a
compact projects-scan row (per-project commits/files/docs-done + counts),
which powers the dashboard's "since snapshot" progress deltas.

### cron

```bash
crontab -e
```

```cron
# Log Freebuff state at 09:15, then retry at 13:15/17:15/21:15 as catch-up.
# Snapshots upsert by calendar day, so extra runs are free and a later retry
# recovers a day missed because the machine was off or the login keyring was
# still locked when cron fired.
# DBUS_SESSION_BUS_ADDRESS is required: cron runs outside your login session,
# so `secret-tool` cannot reach the keychain without it and the logger fails
# with "Cannot autolaunch D-Bus without X11 $DISPLAY". Replace 1000 with your
# uid if different (`id -u`).
15 9,13,17,21 * * * DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus /usr/bin/node /home/andy/Projects/7dayreport/snapshot.js --quiet >> /home/andy/Projects/7dayreport/data/cron.log 2>&1
```

### systemd user timer (recommended — no cron daemon needed)

`Persistent=true` replays a run missed because the machine was off at the
scheduled time, and the four daily slots retry a run that failed because the
login keyring was still locked. Runs are upserts, so extra slots cost nothing.

`~/.config/systemd/user/7dayreport-log.service`:

```ini
[Unit]
Description=Freebuff 7-day snapshot logger

[Service]
Type=oneshot
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
ExecStart=/home/andy/Projects/7dayreport/logger-run.sh
```

`ExecStart` points at `logger-run.sh`, not at Node directly, because two
failures are invisible from inside `snapshot.js`. Node can fail to start at all
— a package upgrade once swapped `libsimdjson.so.36` for `.so.37` and left
`nodejs` linked against the old soname, so every run died with `cannot open
shared object file`. And a run that starts can still be unable to read the
token: the boot catch-up fires at 10:35 before gnome-keyring has registered
`org.freedesktop.secrets`, so it died with `Could not read token from keychain
after 4 attempts` and left only a journal line. The wrapper:

- runs `"$NODE" --version` first, retrying 3× at 2s intervals (a package
  transaction can be mid-flight);
- waits up to 60s for `org.freedesktop.secrets` to appear on the session bus
  (`busctl --user list`) before running — the boot catch-up can beat the
  desktop session to it; a host with no session bus to inspect is not delayed;
- runs `snapshot.js --quiet`; a keychain failure is retried once a minute until
  the login keyring unlocks, up to 45 minutes
  (`SEVEN_DAY_KEYCHAIN_RETRY_SECONDS`) — the keyring is only unlocked by the
  graphical login, which can be half an hour after the boot catch-up run. Any
  other failure is recorded immediately;
- on success clears any stale marker and exits 0;
- on failure classifies the error — missing shared library, missing binary,
  locked/unreachable keyring, rejected token, anything else — writes a one-line
  marker to `data/logger-last-failure.txt` (`ISO-timestamp<TAB>message`),
  appends the same line to `data/logger-failures.tsv`, and exits 1;
- when the keychain window expires it gives up *and writes the day up*: it runs
  `snapshot.js --missed --reason …`, so the day becomes a documented gap whose
  reason carries the last error. The marker — which becomes the notification
  body — stays one sentence: it names the spent window (`… for the whole 2700s
  retry window …`) and ends `recorded <day> as a documented gap (missed-run)`
  (~210 characters, one line). The raw Node output stays in the journal
  (`journalctl --user -u 7dayreport-log.service`) instead of being pasted into
  the marker, so the notification is not cut off mid-error. If that write fails
  too, the marker says the day could not be written up — it never claims a gap
  that was not recorded.

`node snapshot.js --health` reads that marker and reports a failure newer than
the last successful snapshot (`last run` for a keychain or API failure,
`preflight` for a Node that could not start), so a broken night shows up as a
red health line rather than an empty history.

`data/logger-failures.tsv` is the short incident history, newest last: one
`ISO-timestamp<TAB>message` line per UTC day, capped to the last 20 lines
(`SEVEN_DAY_FAILURE_HISTORY_LIMIT`). When the timer retries on an already
broken day only that day's last message is kept, so the cap covers 20 days
rather than a handful of retries. A successful run never deletes it — that is
what lets you see past incidents after the logger recovers.

### Desktop notification on failure

A systemd `OnFailure=` hook raises a desktop notification whenever a run exits
non-zero. Create the notifier service —
`~/.config/systemd/user/7dayreport-log-failure.service`:

```ini
[Unit]
Description=Freebuff logger failure notification

[Service]
Type=oneshot
Environment=DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
ExecStart=/home/andy/Projects/7dayreport/notify-failure.sh
```

and add the hook without editing the logger unit —
`~/.config/systemd/user/7dayreport-log.service.d/onfailure.conf`:

```ini
[Unit]
OnFailure=7dayreport-log-failure.service
```

```bash
systemctl --user daemon-reload
systemctl --user show 7dayreport-log.service -p OnFailure   # confirms the hook
```

`notify-failure.sh` reads the message from `data/logger-last-failure.txt` (the
line's text after the timestamp) and sends it with `notify-send -u critical`.
A failure raised by the boot catch-up run can fire before Cinnamon has
registered its notification daemon (`org.freedesktop.Notifications` is not yet
activatable), so the send is retried up to 6 times, 2 s apart
(`SEVEN_DAY_NOTIFY_ATTEMPTS` / `SEVEN_DAY_NOTIFY_DELAY_SECONDS`); a notifier
that is not installed is not retried. If `notify-send` is missing or still
fails it prints the message to stderr, which lands in the journal
(`journalctl --user -u 7dayreport-log-failure`). It
always exits 0 so the notifier cannot itself fail and loop; point
`SEVEN_DAY_NOTIFY_BIN` at another command to override `notify-send` (it is
called as `<cmd> -u critical -a freebuff <message>`).

`./notify-failure.sh --print` writes the title and message to stdout without
touching the notifier, for checking what a failure would say.

`test/notify-failure.test.js` pins the message pass-through (including tabs),
the journal fallback when the notifier cannot run, `--print`, and the generic
text used when the marker is missing.

If you use the cron line above, point it at `logger-run.sh` too (and drop the
`/usr/bin/node` prefix): the wrapper needs no arguments.

To keep an existing systemd unit without editing it, a drop-in works:

`~/.config/systemd/user/7dayreport-log.service.d/exec.conf`:

```ini
[Service]
ExecStart=
ExecStart=/home/andy/Projects/7dayreport/logger-run.sh
```

`~/.config/systemd/user/7dayreport-log.timer`:

```ini
[Unit]
Description=Daily Freebuff snapshot

[Timer]
OnCalendar=*-*-* 09:15:00
OnCalendar=*-*-* 13:15:00
OnCalendar=*-*-* 17:15:00
OnCalendar=*-*-* 21:15:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now 7dayreport-log.timer
systemctl --user list-timers 7dayreport-log.timer   # shows the next run
```

If you switch to the timer, drop the cron line so the two don't double-run
(harmless, but noisy in `data/cron.log`).

## Projects export (`projects.html`)

`node export-projects.js` renders the current scan as one standalone HTML file
(`public/projects.html`, served at `/projects.html`). The dashboard's **Export
page** button runs the same code through `POST /api/projects/export`, so the CLI
and the route cannot produce different pages.

The page is a single file with no external CSS, scripts, images or fonts — it
opens straight from disk. It records two baselines as lines under the summary,
so a printed or archived copy says what it was measured against:

- `SINCE THE <time> EXPORT: …` — what moved since the previous export
- `SINCE THE <day> SNAPSHOT: …` — what moved since the newest daily snapshot row

Both say `NOTHING MOVED` rather than staying silent, and are omitted entirely
when there is nothing to compare against (a first export, or no snapshot).

**What counts as a change** (the same fields the dashboard's "changed since
export" badge uses): files, activity date, commits, branch, and uncommitted
file count. A project that appears is `new`; one that disappeared is counted as
`gone`. A missing or malformed marker means *unknown*, not "nothing changed",
and the page then simply carries no export line.

**The page's own host project is skipped.** Writing and committing the page
changes that project's files and dirty count — that is the export happening,
not progress, so the marker names the host and the diff leaves it out.

**Repeat exports are no-ops.** If nothing moved since the last export, the page
is not rewritten and the marker does not advance. Leaving the baseline alone is
the point: advancing it on a no-op would make the "since export" line trail one
export behind forever, and rewriting would dirty a tracked page for nothing.

Each write also emits `projects.json` beside the page: the same counts,
baselines and project rows as machine-readable JSON, for anything that should
not parse HTML. It is only written when the page is, so a no-op export leaves
it alone too.

`node export-projects.js --snapshot` writes a second, movement-only page
(`public/since-snapshot.html`) instead: every project that moved since the
newest daily snapshot, uncapped, with `NOTHING MOVED` or `NO SNAPSHOT YET` when
there is nothing to list. It is a view, not a baseline — it never touches the
marker and is rewritten every run. The dashboard's **moved** link renders the
same view on demand at `/api/projects/moved`, so it is never stale, and
`node projects-moved.js` prints it as text from `projects.json`.

Overrides (all optional; tests use them):

- `PROJECTS_EXPORT_PAGE` (or `OUT`) — write the page somewhere else
- `PROJECTS_EXPORT_JSON` — the JSON copy (default `projects.json` beside the page)
- `PROJECTS_SINCE_SNAPSHOT_PAGE` — the `--snapshot` page (default `since-snapshot.html` beside the page)
- `PROJECTS_EXPORT_MARKER` — the baseline file (default `data/projects-export.json`, gitignored)
- `PROJECTS_ROOT` — the directory scanned (default `~/Projects`)
- `SEVEN_DAY_PROJECTS_HISTORY_FILE` — snapshots used for the snapshot line

A first export has no baseline, so it prints/writes no export line; the second
one establishes it.

## Auth

The logger and server read the same auth token the freebuff CLI stores in the
OS keychain (`secret-tool`, service `freebuff-cli`). Overrides:

- `FREEBUFF_TOKEN` — bearer token directly (skips keychain)
- `FREEBUFF_CREDENTIALS_PATH` — credentials.json path used as the keychain account
- `FREEBUFF_API_BASE` — default `https://www.codebuff.com`
- `SEVEN_DAY_HISTORY_FILE` — override history path
- `SEVEN_DAY_PROJECTS_HISTORY_FILE` — override projects history path
- `SEVEN_DAY_NODE` — Node binary the wrapper preflights and runs (default
  `/usr/bin/node`)
- `SEVEN_DAY_PREFLIGHT_ATTEMPTS` / `SEVEN_DAY_PREFLIGHT_DELAY_SECONDS` —
  wrapper retry count and gap (defaults 3 and 2)
- `SEVEN_DAY_KEYRING_WAIT_SECONDS` / `SEVEN_DAY_KEYRING_POLL_SECONDS` — how
  long the wrapper waits for `org.freedesktop.secrets` before running, and the
  poll gap (defaults 60 and 5; a host with no session bus is not delayed)
- `SEVEN_DAY_KEYCHAIN_RETRY_SECONDS` / `SEVEN_DAY_SNAPSHOT_DELAY_SECONDS` —
  how long the wrapper keeps retrying a keychain failure and the gap between
  attempts (defaults 2700 and 60)
- `SEVEN_DAY_FAILURE_HISTORY_LIMIT` — lines kept in
  `data/logger-failures.tsv` (default 20)
- `SEVEN_DAY_NOTIFY_BIN` — command `notify-failure.sh` uses to notify
  (default `notify-send`)
- `PORT` / `HOST` — server bind (default `127.0.0.1:4177`)

## Routes

| Route | Method | Returns |
|---|---|---|
| `/` | GET | dashboard UI |
| `/api/report` | GET | `{ report, cache }` — 7-day summary (live + history; cached ~30s, `?force=1` skips the cache; `cache.ageMs` says how old the served copy is) |
| `/api/log` | POST | capture snapshot now, returns updated `{ report }` |
| `/api/history` | GET | raw history rows (inspection) |
| `/api/projects` | GET | `{ projects }` — progress across `~/Projects` (git facts + doc summaries, cached ~60s; `?force=1` rescans) |
| `/api/projects/history` | GET | `{ rows }` — daily projects snapshots (progress over time) |
| `/api/projects/moved` | GET | the movement-only page as HTML, rendered on demand from the newest snapshot (the dashboard's `moved` link) |
| `/api/projects/export` | POST | write `public/projects.html` and mark it as the baseline; `{ wrote, unchanged, bytes, projects, host, exportedAt }` — `wrote: null`/`unchanged: true` when nothing moved |
| `/projects.html` | GET | static export of the project list (regenerate with `node export-projects.js`) |

## Files

- `freebuff.js` — shared lib: token, API, JSONL history, `buildReport()`
- `projects.js` — project progress scanner: git/filesystem facts + progress-doc
  summaries for every directory under `PROJECTS_ROOT` (default `~/Projects`),
  plus the daily projects snapshot (JSONL, upsert by day)
- `server.js` — HTTP server + `--print` text mode
- `export-projects.js` — writes `public/projects.html`, a standalone HTML
  export of the current project list (same scanner as `/api/projects`), with
  the export/snapshot baseline lines and the no-op rule above; `--snapshot`
  writes the movement-only page instead
- `projects-moved.js` — prints what moved since the newest snapshot from the
  exported `projects.json` (read-only, no scan)
- `snapshot.js` — daily logger CLI (Freebuff state + projects progress row);
  `--health` / `--health --json` checks node, auth/API, history freshness and
  the last failed run (Node startup or keychain/snapshot); `--missed --reason
  "…"` writes today up as a documented gap (never over a real snapshot)
- `logger-run.sh` — preflight + run wrapper for cron/systemd (see above);
  waits for the login keyring, retries a keychain failure, and writes
  `data/logger-last-failure.txt` plus a `data/logger-failures.tsv` line when a
  run fails (Node startup or snapshot); `test/retry-window.test.js` proves the
  retry window with a stubbed `secret-tool`, no boot needed, and pins the
  shipped 2700 s default in fake time
- `notify-failure.sh` — `OnFailure=` notifier: reads the marker and raises a
  desktop notification (falls back to stderr/journal); `--print` previews the
  text; covered by `test/notify-failure.test.js`
- `backfill-streak.js` — writes `source: "streak-backfill"` rows for days with
  no snapshot: streak length derived from the newest real snapshot, `session`
  left null so the day never counts as having spend data
- a day the logger never captured and the streak cannot reconstruct (the host
  was off and the keyring stayed locked past every retry) is recorded by
  `snapshot.js --missed` as `source: "missed-run"` with just `day`, `timeZone`,
  `reason` and `evidence` — no `session` and no `streak`, so the gap stays
  visible in the history instead of being invented; the dashboard prints its
  reason under the day (the tile shows the opening; the whole reason is its
  tooltip and label, and tapping it — or Enter/Space — opens the full sentence
  in place, since a touch screen has no hover tooltip; refreshing or reloading
  the table closes every opened reason again, so a reload never leaves one
  expanded), `--health` lists it as a `documented gap`, and any later successful
  run replaces the row
- `gaps.js` — the one definition of a documented gap (`source: "missed-run"`
  with no session) and of a recorded day; `--health` and the report both ask
  it, so a row cannot be an explained gap in one view and an unexplained hole
  in the other (`test/gap-views.test.js` pins that). It also owns
  `GAP_REASON_LIMIT` (88) and `shortenReason()`: `--health` prints the gap's
  reason through it and the page's cell cuts at the same width, so one reason
  is not two different lengths in the terminal and the tile
- `7dayreport.sh` — one-shot launcher (snapshot → server if needed → open browser)
- `public/index.html` — dashboard UI (projects panel: filter chips, sort,
  text search, detail modal, snapshot deltas); the day table is headed
  `<recorded>/<expected> days recorded · N documented gaps`, the same count
  `--health` gives; under 560 px wide the seven day tiles wrap into two
  columns, so every day — including a missed one — stays on screen and tappable
  instead of being pushed off the side
- `public/projects.html` — generated static export of the project list
- `data/history.jsonl` — your local per-day history (gitignored, created at
  first log)
- `data/projects-history.jsonl` — daily projects snapshots (gitignored,
  created at first log)
- `data/logger-last-failure.txt` — latest failed-run marker (gitignored)
- `data/logger-failures.tsv` — capped history of failed runs (gitignored)
