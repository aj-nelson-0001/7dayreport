/**
 * One documented gap, shown the same way in `--health` and on the page.
 *
 * Both views now ask gaps.js what a documented gap is (`isDocumentedGap`), so
 * this test feeds one history through both and compares what a reader sees:
 * the same day, the same reason, and no invented numbers. It also pins the
 * case the two views used to disagree about — a `missed-run` row that carries a
 * session is a real snapshot and must stay recorded, not become a gap.
 *
 * The page half is checked from the served HTML: the day cell's visible text
 * comes from the same `shortGap()` the test lifts out of `public/index.html`,
 * and the badge tooltip keeps the whole reason. (That the page paints it in a
 * browser is not something a unit test can claim.)
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

const dir = await mkdtemp(path.join(os.tmpdir(), "7dayreport-gap-views-"));
after(() => rm(dir, { recursive: true, force: true }));

process.env.SEVEN_DAY_HISTORY_FILE = path.join(dir, "history.jsonl");
process.env.FREEBUFF_TOKEN = "fixture-token";
process.env.FREEBUFF_API_BASE = "http://127.0.0.1:1";
process.env.FREEBUFF_TIMEOUT_MS = "1000";

const { dayKey, shiftDay, loadHistory, buildReport } = await import("../freebuff.js");
const { checkHealth, formatHealth } = await import("../snapshot.js");
const { documentedGaps, shortenReason, GAP_REASON_LIMIT } = await import("../gaps.js");

const REASON =
  "No snapshot: the host was off 00:01-21:27, so the only run of the day was the " +
  "21:28 boot catch-up, which failed on the locked login keyring (unlocked at the " +
  "21:58 login). The next scheduled run was 09:15 the following morning.";

const today = dayKey(new Date(), "UTC");
const capturedDay = shiftDay(today, -1);
// A `missed-run` row the logger's own upsert later replaced with a snapshot.
const replacedDay = shiftDay(today, -2);
const gapDay = shiftDay(today, -3);
// A malformed row: the gap flag with a session attached. The session is the
// record; neither view may turn this into an explained gap.
const malformedDay = shiftDay(today, -4);

const captured = (day) =>
  JSON.stringify({
    day,
    timeZone: "UTC",
    capturedAt: `${day}T13:16:00.000Z`,
    session: { status: "active", freebucks: { daily: { spent: 4, limit: 10, remaining: 6 } } },
    streak: { streak: 3, todayUsed: true },
  });

await writeFile(
  process.env.SEVEN_DAY_HISTORY_FILE,
  [
    JSON.stringify({ day: replacedDay, timeZone: "UTC", capturedAt: null, source: "missed-run", reason: "old gap" }),
    captured(replacedDay),
    JSON.stringify({ day: gapDay, timeZone: "UTC", capturedAt: null, source: "missed-run", reason: REASON }),
    JSON.stringify({ day: malformedDay, timeZone: "UTC", capturedAt: null, source: "missed-run", reason: "should not show", session: { status: "active" } }),
    captured(capturedDay),
  ].join("\n") + "\n",
);

const health = await checkHealth();
const history = await loadHistory();
const report = buildReport(history, {
  streak: { streak: 3, timeZone: "UTC", lastUsageDate: capturedDay, todayUsed: false },
  session: null,
});

/** The page's own shortGap()/esc()/countWindow(), lifted from the served HTML. */
async function pageHelpers() {
  const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
  const shortGap = html.match(/const shortGap = [\s\S]*?\n\};/);
  const esc = html.match(/const esc = [\s\S]*?\n/);
  const countWindow = html.match(/const countWindow = [\s\S]*?\n\};/);
  assert.ok(shortGap, "public/index.html still defines shortGap()");
  assert.ok(esc, "public/index.html still defines esc()");
  assert.ok(countWindow, "public/index.html still defines countWindow()");
  const context = vm.createContext({});
  vm.runInContext(
    `${esc[0]}\n${shortGap[0]}\n${countWindow[0]}\nthis.shortGap = shortGap; this.esc = esc; this.countWindow = countWindow;`,
    context,
  );
  return { html, ...context };
}

test("both views derive the same one gap from the shared definition", () => {
  assert.deepEqual(
    documentedGaps(history, report.window),
    [{ day: gapDay, reason: REASON }],
    "the replaced row is a snapshot, the malformed row has a session, neither is a gap",
  );
  assert.deepEqual(health.history.gaps, [{ day: gapDay, reason: REASON }]);
});

test("--health and the page name the same day with the same reason", async () => {
  const reported = report.days.find((d) => d.day === gapDay);
  assert.equal(reported.gapReason, REASON, "the page's day object carries the whole reason");
  assert.equal(reported.recorded, false, "a gap is not a recorded day");
  assert.equal(reported.spent, null, "and invents no spend");
  assert.equal(reported.balance, null);

  const line = formatHealth(health)
    .split("\n")
    .find((l) => l.includes("documented gap"));
  assert.ok(line?.includes(gapDay), "the health line names the day");
  assert.ok(line?.includes(REASON.slice(0, 40)), "and starts from the same reason text");

  const { shortGap, esc, html } = await pageHelpers();
  const visible = shortGap(reported.gapReason);
  assert.equal(
    visible,
    REASON.slice(0, GAP_REASON_LIMIT - 1).trimEnd() + "\u2026",
    "the cell shows the opening as text",
  );
  assert.ok(visible.length <= GAP_REASON_LIMIT);
  // One rule, two views: the health line's reason and the tile's text are the
  // same cut of the same string, not two lengths that happen to look alike.
  assert.equal(shortGap(reported.gapReason), shortenReason(reported.gapReason));
  assert.equal(
    visible,
    line.split(" \u2014 ").slice(1).join(" \u2014 "),
    "--health and the day cell cut the reason at the same width",
  );
  assert.equal(esc(reported.gapReason), esc(REASON), "the tooltip carries the full reason");
  assert.match(
    html,
    /gapWhy"[^>]*\btabindex="0"[^>]*title="\$\{esc\(d\.gapReason\)\}"[^>]*aria-label="\$\{esc\(d\.gapReason\)\}"[^>]*>\$\{esc\(shortGap\(d\.gapReason\)\)\}/,
    "the day cell renders the reason as visible, focusable text with the full reason as its label",
  );
  assert.match(
    html,
    /\.day \.nums \.gapWhy \{[^}]*cursor: help/,
    "the truncated cell says it holds more than it shows",
  );
  assert.match(
    html,
    /\.day \.nums \.gapWhy:focus-visible \{[^}]*outline/,
    "and a keyboard focus is visible, not only a mouse hover",
  );
});

test("the day table states the same denominator as --health", async () => {
  const { countWindow, html } = await pageHelpers();
  const recorded = report.days.filter((d) => d.recorded).length;
  assert.equal(recorded, health.history.recordedDays, "same recorded count as --health");
  assert.equal(report.days.length, health.history.expectedDays, "same window size");
  assert.equal(
    countWindow(report.days),
    `${recorded}/${report.days.length} days recorded \u00b7 1 documented gap`,
    "the gap is named beside the denominator",
  );
  assert.match(html, /<h2>Activity window <span id="stripCount"/, "it sits in the day table's heading");
  assert.match(
    html,
    /getElementById\("stripCount"\)\.textContent = countWindow\(report\.days\)/,
    "and the table is rendered from that count",
  );
  // No gaps: the suffix disappears rather than reading "0 documented gaps".
  const noGaps = report.days.map((d) => ({ ...d, gapReason: null }));
  assert.equal(countWindow(noGaps), `${recorded}/${report.days.length} days recorded`);
});

test("the malformed session row is recorded and never explained away", () => {
  const day = report.days.find((d) => d.day === malformedDay);
  assert.equal(day.gapReason, null, "the page does not show a gap for a day with a snapshot");
  assert.equal(day.recorded, true, "it counts as a recorded day in the report");
  assert.ok(!health.history.gaps.some((g) => g.day === malformedDay), "--health agrees");
  assert.ok(!health.history.missingDays.includes(malformedDay), "and does not call it missing");
});
