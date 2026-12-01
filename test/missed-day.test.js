/**
 * `snapshot.js --missed` writes up a day the logger never captured.
 *
 * The row is an explanation and nothing more: a day, time zone, reason and
 * evidence, with no session and no streak, so the report can never read spend
 * numbers off it. A real snapshot for the day is never overwritten — history is
 * one row per day, so a later successful run replaces the gap.
 *
 * The file is passed explicitly, so these tests never touch data/history.jsonl.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { recordMissedDay } = await import("../snapshot.js");

/** A history file holding one captured day in a known time zone. */
async function fixture(t, rows = []) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "7dayreport-missed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "history.jsonl");
  await writeFile(file, rows.join("\n") + (rows.length ? "\n" : ""));
  return { dir, file };
}

const capturedRow = (day, timeZone = "Europe/London") =>
  JSON.stringify({
    day,
    timeZone,
    capturedAt: `${day}T13:16:00.000Z`,
    session: { status: "active" },
    streak: { streak: 3, todayUsed: true },
  });

const readRows = async (file) =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test("a missed day is written up with the report's day and time zone", async (t) => {
  const { file } = await fixture(t, [capturedRow("2026-11-29")]);

  const result = await recordMissedDay({
    reason: "No snapshot: the login keyring stayed locked for the whole retry window.",
    evidence: "journalctl --user -u 7dayreport-log.service",
    file,
    now: new Date("2026-12-01T15:00:00Z"),
  });

  assert.equal(result.written, true);
  assert.equal(result.day, "2026-12-01");
  const row = (await readRows(file)).at(-1);
  assert.deepEqual(row, {
    day: "2026-12-01",
    timeZone: "Europe/London",
    capturedAt: null,
    source: "missed-run",
    reason: "No snapshot: the login keyring stayed locked for the whole retry window.",
    evidence: "journalctl --user -u 7dayreport-log.service",
  });
  assert.equal("session" in row, false, "no session means no inventable spend numbers");
  assert.equal("streak" in row, false, "a gap never claims a streak");
});

test("a day that already has a snapshot is never replaced by a gap", async (t) => {
  const { file } = await fixture(t, [capturedRow("2026-12-01")]);
  const before = await readFile(file, "utf8");

  const result = await recordMissedDay({
    reason: "No snapshot: the login keyring stayed locked for the whole retry window.",
    file,
    now: new Date("2026-12-01T15:00:00Z"),
  });

  assert.equal(result.written, false);
  assert.equal(result.reason, "already logged today");
  assert.equal(await readFile(file, "utf8"), before, "the captured day is untouched");
});

test("the reason is collapsed to one line for markers and notifications", async (t) => {
  const { file } = await fixture(t);

  await recordMissedDay({
    reason: "No snapshot:\n  the keyring\twas locked.  ",
    file,
    now: new Date("2026-12-01T15:00:00Z"),
  });

  const row = (await readRows(file)).at(-1);
  assert.equal(row.reason, "No snapshot: the keyring was locked.");
  assert.equal(row.evidence, null, "evidence is optional");
});
