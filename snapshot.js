#!/usr/bin/env node
/**
 * Daily snapshot logger for the Freebuff 7-day report.
 *
 *   node snapshot.js           # capture now, upsert today's row, print summary
 *   node snapshot.js --quiet   # capture, print nothing on success
 *   node snapshot.js --health  # check keychain/API/history freshness (exit 1 if broken)
 *   node snapshot.js --missed --reason "..."   # write today up as a documented gap
 *
 * Run this once a day (cron/systemd timer — see README) and the report's
 * per-day spend numbers fill in as real history accumulates. Safe to run
 * multiple times per day: it upserts by calendar day, keeping one row per day.
 *
 * `--health` cannot see two failure modes: Node failing to start at all (e.g.
 * a package upgrade breaking a shared library), and a run that starts but
 * cannot read the login keychain (a boot catch-up run beats gnome-keyring to
 * the session bus). logger-run.sh runs before Node and records either case in
 * data/logger-last-failure.txt, which --health reports here.
 *
 * A day the logger knows it missed is written to history as
 * `source: "missed-run"` with a reason. --health lists those separately from
 * days nothing explains, so a documented gap is not confused with a hole.
 * logger-run.sh calls --missed when its keychain retry window expires, so the
 * day it gave up on is explained instead of reading like an unexplained loss.
 */

import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  captureSnapshot,
  loadHistory,
  saveSnapshot,
  totalBalance,
  formatDuration,
  REPORT_DAYS,
  HISTORY_FILE,
  fetchLive,
  dayKey,
  windowDays,
} from "./freebuff.js";
import { captureProjectsSnapshot, loadProjectsHistory } from "./projects.js";

const args = process.argv.slice(2);
const quiet = args.includes("--quiet");
const health = args.includes("--health");
const json = args.includes("--json");

const missed = args.includes("--missed");
const option = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : (args[at + 1] ?? null);
};

const FAILURE_FILE = path.join(path.dirname(HISTORY_FILE), "logger-last-failure.txt");
// logger-run.sh prefixes its own hints for the two cases it records; anything
// else in the marker came from a run that started but did not finish.
const NODE_STARTUP_MESSAGE = /^Node (cannot start|not found|failed its startup preflight)/;

/**
 * Read the marker logger-run.sh writes when a run failed (Node could not start,
 * or it started and the keychain/snapshot failed).
 * A successful run deletes it; one that predates the newest snapshot is
 * ignored so a repaired failure cannot keep the health check red.
 */
async function readPreflightFailure(lastCapturedAt) {
  let raw;
  try {
    raw = await readFile(FAILURE_FILE, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { recent: false, at: null, message: null, kind: null };
    throw err;
  }
  const [at, ...rest] = raw.trim().split("\t");
  const message = rest.join("\t").trim() || raw.trim();
  const kind = NODE_STARTUP_MESSAGE.test(message) ? "node" : "snapshot";
  // Compare file times, not the text timestamp: `date -Ins` and other writers
  // format seconds differently and Date.parse() is not a reliable comparator.
  const { mtimeMs } = await stat(FAILURE_FILE);
  const recent = !lastCapturedAt || mtimeMs > Date.parse(lastCapturedAt);
  return { recent, at: at || null, message, kind };
}

/** Check that this host can log, and that it actually has been logging. */
async function checkHealth() {
  const checkedAt = new Date().toISOString();

  let live = null;
  let apiError = null;
  try {
    live = await fetchLive();
  } catch (err) {
    apiError = err.message || String(err);
  }

  const history = await loadHistory();
  const captured = [...history.values()]
    .filter((s) => s.session && s.capturedAt)
    .sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)));
  const last = captured[0] || null;

  const timeZone = live?.streak?.timeZone || last?.timeZone || "UTC";
  const today = dayKey(new Date(), timeZone);
  const window = windowDays(today, REPORT_DAYS);
  const recorded = new Set(captured.map((s) => s.day));
  // A documented gap is recorded history explaining a day the logger missed.
  // It stays out of `recorded` (no snapshot means no spend numbers) and out of
  // `missingDays` (nothing is unexplained), and is reported on its own line.
  const gaps = [...history.values()]
    .filter((s) => s && s.source === "missed-run" && window.includes(s.day) && !recorded.has(s.day))
    .map((s) => ({ day: s.day, reason: typeof s.reason === "string" ? s.reason : null }))
    .sort((a, b) => a.day.localeCompare(b.day));
  const gapDays = new Set(gaps.map((gap) => gap.day));
  const missingDays = window.filter((day) => !recorded.has(day) && !gapDays.has(day));
  const todayLogged = recorded.has(today);
  const ageHours = last ? (Date.now() - Date.parse(last.capturedAt)) / 3600000 : null;
  // Same thresholds as buildLoggerStatus(): today logged is ok; a snapshot
  // within 25h means today's run is merely due; anything older is stale.
  const status = todayLogged ? "ok" : ageHours !== null && ageHours <= 25 ? "due" : "stale";

  const preflight = await readPreflightFailure(last?.capturedAt || null);
  const ok = !apiError && status !== "stale" && !preflight.recent;

  return {
    ok,
    checkedAt,
    node: process.version,
    api: {
      ok: !apiError,
      error: apiError,
      streak: live?.streak?.streak ?? null,
      todayUsed: live?.streak?.todayUsed ?? null,
      fetchedAt: live?.fetchedAt ?? null,
    },
    history: {
      status,
      lastDay: last?.day ?? null,
      lastCapturedAt: last?.capturedAt ?? null,
      hoursSinceLastLog: ageHours === null ? null : Math.round(ageHours * 10) / 10,
      today,
      todayLogged,
      timeZone,
      recordedDays: window.filter((day) => recorded.has(day)).length,
      expectedDays: window.length,
      missingDays,
      gaps,
    },
    preflight,
  };
}

/**
 * Write up a day the logger never captured as `source: "missed-run"`.
 *
 * The row carries a day, time zone, reason and evidence and nothing else: no
 * session and no streak, so the report shows an explained gap rather than
 * inventing spend for a day with no snapshot. A day that already has a real
 * snapshot is never overwritten — a later run that captures the day replaces
 * this row through the normal one-row-per-day upsert.
 */
export async function recordMissedDay({
  reason,
  evidence = null,
  timeZone = null,
  file = HISTORY_FILE,
  now = new Date(),
} = {}) {
  const history = await loadHistory(file);
  const known = [...history.values()]
    .filter((s) => s && typeof s.timeZone === "string")
    .sort((a, b) => String(b.day).localeCompare(String(a.day)))[0];
  const tz =
    timeZone || known?.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const day = dayKey(now, tz);

  const existing = history.get(day);
  if (existing && existing.session) {
    return { written: false, day, timeZone: tz, reason: "already logged today" };
  }

  // Markers are TAB-separated and notifications are one line, so keep the text
  // on one line: the reason is prose from a shell wrapper.
  const text = String(reason ?? "")
    .replace(/\s+/g, " ")
    .trim() || `No snapshot: the logger did not capture ${day}.`;

  const row = { day, timeZone: tz, capturedAt: null, source: "missed-run", reason: text, evidence };
  await saveSnapshot(row, file);
  return { written: true, day, timeZone: tz, reason: text };
}

/** One line for a documented gap; --json keeps the full reason. */
function shortenReason(reason, max = 88) {
  if (!reason) return "no reason recorded";
  return reason.length > max ? `${reason.slice(0, max - 1).trimEnd()}\u2026` : reason;
}

function formatHealth(h) {
  const mark = (ok) => (ok ? "\u2713" : "\u2717");
  const g = h.history;
  const lines = [`Freebuff logger health \u00b7 ${new Date(h.checkedAt).toLocaleString()}`];

  lines.push(`  node            ${h.node} ${mark(true)}`);
  lines.push(
    h.api.ok
      ? `  auth + API      ok \u00b7 streak ${h.api.streak ?? "?"} \u00b7 today used ${h.api.todayUsed === null ? "?" : h.api.todayUsed ? "yes" : "no"} ${mark(true)}`
      : `  auth + API      ${mark(false)} ${h.api.error}`,
  );

  const lastText = g.lastCapturedAt
    ? `${g.lastDay} ${new Date(g.lastCapturedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : "never";
  const state =
    g.status === "ok"
      ? `today logged ${mark(true)}`
      : g.status === "due"
        ? "today not logged yet (due)"
        : `stale ${mark(false)}`;
  lines.push(`  last snapshot   ${lastText} \u00b7 ${state} \u00b7 ${g.recordedDays}/${g.expectedDays} days recorded`);
  if (g.missingDays.length) lines.push(`  missing days    ${g.missingDays.join(", ")}`);
  for (const gap of g.gaps) {
    lines.push(`  documented gap  ${gap.day} \u2014 ${shortenReason(gap.reason)}`);
  }

  if (h.preflight.recent) {
    if (h.preflight.kind === "node") {
      lines.push(`  preflight       ${mark(false)} ${h.preflight.message}`);
      lines.push("                  fix: reinstall nodejs (or point SEVEN_DAY_NODE at a working node), then re-run");
    } else {
      // The message already says what to fix (keyring, token, API).
      lines.push(`  last run        ${mark(false)} ${h.preflight.message}`);
    }
  } else {
    lines.push(`  preflight       no node-startup failure recorded ${mark(true)}`);
  }

  lines.push("");
  lines.push(`logger health: ${h.ok ? "OK" : "FAIL"}`);
  if (g.status === "stale") {
    lines.push("  history is stale \u2014 run `node snapshot.js`, then check `systemctl --user status 7dayreport-log.timer`");
  }
  if (h.preflight.recent) {
    lines.push("  the last scheduled run failed \u2014 fix the cause above, then run `./logger-run.sh`");
  }
  return lines.join("\n");
}

export { checkHealth, formatHealth };

// Importing this file (the tests do) must not capture a snapshot.
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain && health) {
  try {
    const result = await checkHealth();
    process.stdout.write((json ? JSON.stringify(result, null, 2) : formatHealth(result)) + "\n");
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(`health check failed: ${err.message || err}`);
    process.exit(1);
  }
}

if (isMain && missed) {
  try {
    const result = await recordMissedDay({
      reason: option("--reason"),
      evidence: option("--evidence"),
    });
    process.stdout.write(
      (json ? JSON.stringify(result, null, 2) : `${result.written ? "recorded" : "skipped"} ${result.day} as a documented gap (missed-run)${result.written ? "" : ` — ${result.reason}`}`) + "\n",
    );
    process.exit(0);
  } catch (err) {
    console.error(`missed-day write failed: ${err.message || err}`);
    process.exit(1);
  }
}

if (isMain) {
  try {
    const snap = await captureSnapshot();
    const history = await loadHistory();
    // Same daily run also records a compact projects-scan row (progress over time).
    const projSnap = await captureProjectsSnapshot({ day: snap.day });
    const projHistory = await loadProjectsHistory();

    if (!quiet) {
      const balance = totalBalance(snap.session);
      const daily = snap.session?.freebucks?.daily || {};
      const streak = snap.streak || {};
      const lines = [
        `Snapshot saved for ${snap.day} (${snap.timeZone})`,
        `  balance ${balance} (daily ${daily.remaining ?? "?"}/${daily.limit ?? "?"}, wallet ${snap.session?.freebucks?.wallet?.balance ?? "?"})`,
        `  streak ${streak.streak ?? "?"} days · today used ${streak.todayUsed ? "yes" : "no"} · credited ${streak.todayCredited ? "yes" : "no"}`,
        `  history now has ${history.size} day${history.size === 1 ? "" : "s"} (${REPORT_DAYS}-day window fills up as days accumulate)`,
        `  projects ${projSnap.counts.total} total · ${projSnap.counts.active7d} active this week · ${projSnap.counts.withDocs} with docs · ${projHistory.size} snapshot day${projHistory.size === 1 ? "" : "s"}`,
      ];
      // Same warning the dashboard and --print show: the run captured no usage
      // today, so an existing streak will end at the next reset.
      if (streak.todayUsed === false && (streak.streak ?? 0) > 0) {
        const resetMs = streak.nextResetAt ? Date.parse(streak.nextResetAt) - Date.now() : null;
        const left = resetMs === null || Number.isNaN(resetMs) ? null : Math.max(0, resetMs);
        lines.push(
          `  ⚠ no usage today — ${left === null ? "streak ends at the next reset" : `use Freebuff within ${formatDuration(left)} to keep the ${streak.streak}-day streak`}` +
            (streak.nextResetAt ? ` (reset ${new Date(streak.nextResetAt).toLocaleString()})` : ""),
        );
      }

      console.log(lines.join("\n"));
    }
    process.exit(0);
  } catch (err) {
    console.error(`snapshot failed: ${err.message || err}`);
    process.exit(1);
  }
}
