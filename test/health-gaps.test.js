/**
 * A documented missed day (history row with source "missed-run") must be
 * reported as an explained gap: not a recorded day, and not an unexplained
 * hole. The environment is pointed at a fixture history before snapshot.js is
 * imported, and the API is pointed at a closed local port, so the health check
 * inspects history without touching the real data directory or the network.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const dir = await mkdtemp(path.join(os.tmpdir(), "7dayreport-health-"));
after(() => rm(dir, { recursive: true, force: true }));

process.env.SEVEN_DAY_HISTORY_FILE = path.join(dir, "history.jsonl");
process.env.FREEBUFF_TOKEN = "fixture-token";
process.env.FREEBUFF_API_BASE = "http://127.0.0.1:1";
process.env.FREEBUFF_TIMEOUT_MS = "1000";

const { dayKey, shiftDay, REPORT_DAYS } = await import("../freebuff.js");
const { checkHealth, formatHealth } = await import("../snapshot.js");

const REASON =
  "No snapshot: the host was off 00:01-21:27, so the only run of the day was the " +
  "21:28 boot catch-up, which failed on the locked login keyring (unlocked at the " +
  "21:58 login). The next scheduled run was 09:15 the following morning.";

const today = dayKey(new Date(), "UTC");
const lastDay = shiftDay(today, -1);
const gapDay = shiftDay(today, -3);
const alsoCaptured = shiftDay(today, -2);
const oldGapDay = shiftDay(today, -30);

const capturedRow = (day) =>
  JSON.stringify({
    day,
    timeZone: "UTC",
    capturedAt: `${day}T13:16:00.000Z`,
    session: { status: "active" },
    streak: { streak: 1, todayUsed: true },
  });
const gapRow = (day, reason = REASON) =>
  JSON.stringify({ day, timeZone: "Europe/London", capturedAt: null, source: "missed-run", reason });

await writeFile(
  process.env.SEVEN_DAY_HISTORY_FILE,
  [
    capturedRow(lastDay),
    gapRow(gapDay),
    // A day with a snapshot and a stale gap row: the last row wins, as the
    // logger's per-day upsert intends, and the snapshot is the real record.
    gapRow(alsoCaptured),
    capturedRow(alsoCaptured),
    // Outside the 7-day window: not reported at all.
    gapRow(oldGapDay),
  ].join("\n") + "\n",
);

const health = await checkHealth();

test("a documented gap is reported on its own, not as a missing day", () => {
  assert.deepEqual(
    health.history.gaps,
    [{ day: gapDay, reason: REASON }],
    "only in-window gaps without a snapshot are reported",
  );
  assert.ok(!health.history.missingDays.includes(gapDay), "the gap is explained");
  assert.ok(!health.history.missingDays.includes(oldGapDay), "old gaps are out of the window");
  assert.ok(!health.history.missingDays.includes(alsoCaptured), "a snapshot still counts");
  assert.equal(health.history.missingDays.length, REPORT_DAYS - 2 - 1);
  assert.equal(health.history.recordedDays, 2, "a gap is never counted as recorded");
  assert.equal(health.history.expectedDays, REPORT_DAYS);
});

test("formatHealth prints the gap with its reason and keeps the full text in --json", () => {
  const text = formatHealth(health);
  assert.match(text, new RegExp(`documented gap\\s+${gapDay} \\u2014 No snapshot: the host was off`));
  assert.match(text, /\u2026/, "the one-line reason is truncated");
  assert.doesNotMatch(text, new RegExp(`missing days.*${gapDay}`));
  assert.doesNotMatch(text, new RegExp(`missing days.*${alsoCaptured}`));

  const json = JSON.parse(JSON.stringify(health));
  assert.equal(json.history.gaps[0].reason, REASON, "--json keeps the whole reason");
});

test("a gap row with no reason is still explained rather than hidden", () => {
  const text = formatHealth({
    ...health,
    history: { ...health.history, gaps: [{ day: gapDay, reason: null }] },
  });
  assert.match(text, new RegExp(`documented gap\\s+${gapDay} \\u2014 no reason recorded`));
});
