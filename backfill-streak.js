#!/usr/bin/env node
/**
 * Backfill days the daily logger missed, using only what the streak proves.
 *
 * A missed day has no spend or balance figures — the API exposes no per-day
 * history — and this script invents none. It writes rows shaped
 *
 *   { day, timeZone, capturedAt: null, source: "streak-backfill",
 *     streakOnDay, derivedFrom: { day, streak } }
 *
 * with no `session`, so `buildReport()` still reports those days as
 * unrecorded and never folds them into "days with spend data".
 *
 * `streakOnDay` is derived from the newest real snapshot: a streak advances by
 * exactly one per active day, so a day N days before the anchor had streak
 * anchor.streak - N. Only days inside the report window that have no row at
 * all are touched; days after the anchor cannot be derived this way and are
 * left for the logger.
 *
 *   node backfill-streak.js            # write the derived rows
 *   node backfill-streak.js --dry-run  # show what would be written
 */

import {
  loadHistory,
  saveSnapshot,
  dayKey,
  shiftDay,
  daysBetween,
  REPORT_DAYS,
} from "./freebuff.js";

const dryRun = process.argv.includes("--dry-run");

const history = await loadHistory();
const real = [...history.values()].filter(
  (s) => s.session && typeof s.streak?.streak === "number",
);
if (!real.length) {
  console.error("no captured snapshot with a session yet — run `node snapshot.js` first");
  process.exit(1);
}

const anchor = real.reduce((a, b) => (b.day > a.day ? b : a));
const tz = anchor.timeZone || "UTC";
const today = dayKey(new Date(), tz);
const window = Array.from({ length: REPORT_DAYS }, (_, i) =>
  shiftDay(today, i - (REPORT_DAYS - 1)),
);

const anchorStreak = anchor.streak.streak;
const written = [];

for (const day of window) {
  if (history.has(day)) continue;

  const daysBeforeAnchor = daysBetween(day, anchor.day); // > 0 when earlier
  const streakOnDay = anchorStreak - daysBeforeAnchor;

  if (daysBeforeAnchor <= 0) {
    console.warn(`skip ${day}: after the newest snapshot (${anchor.day}) — only the logger can capture it`);
    continue;
  }
  if (streakOnDay < 1) {
    console.warn(`skip ${day}: streak ${streakOnDay} falls before the run anchored by ${anchor.day}`);
    continue;
  }

  const row = {
    day,
    timeZone: tz,
    capturedAt: null,
    source: "streak-backfill",
    streakOnDay,
    derivedFrom: { day: anchor.day, streak: anchorStreak },
  };

  if (!dryRun) await saveSnapshot(row);
  written.push(row);
}

if (!written.length) {
  console.log("nothing to backfill — every day in the window already has a row");
} else {
  console.log(`${dryRun ? "would backfill" : "backfilled"} ${written.length} day(s):`);
  for (const row of written) {
    console.log(
      `  ${row.day}  streak ${row.streakOnDay} (derived from ${row.derivedFrom.day} streak ${row.derivedFrom.streak})` +
        (dryRun ? "" : "  · no spend/balance — unlogged"),
    );
  }
}
