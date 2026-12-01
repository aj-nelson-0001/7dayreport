/**
 * logger-run.sh: the preflight + run wrapper for the systemd timer.
 *
 * Two failures are invisible from inside snapshot.js — Node failing to start
 * (a package upgrade swapped libsimdjson.so.36 for .so.37 and left nodejs
 * linked against the old soname) and a run that starts but cannot read the
 * login keyring (the boot catch-up run can beat gnome-keyring to the session
 * bus). These tests point SEVEN_DAY_NODE at fake binaries and assert the
 * wrapper's outcomes: actionable marker + exit 1 for a broken shared library,
 * a different hint when the binary is missing, a clean marker-clearing run
 * when Node works, a boot run that waits for the Secret Service to reach the
 * session bus, and a keyring failure that is retried and then recorded rather
 * than left in the journal alone.
 *
 * The script is copied into a temp directory so $DIR (and therefore the marker
 * under data/) stays in the fixture, never in the real data directory.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";

const SOURCE = new URL("../logger-run.sh", import.meta.url).pathname;

/** Run the wrapper's copy with a controlled environment; never throws on exit 1. */
function run(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(script, [], {
      env: {
        ...process.env,
        SEVEN_DAY_PREFLIGHT_ATTEMPTS: "1",
        // The keyring probe is about the host session bus, not this script: a
        // CI box without one must not spend the boot wait before each run.
        SEVEN_DAY_KEYRING_WAIT_SECONDS: "0",
        SEVEN_DAY_SNAPSHOT_DELAY_SECONDS: "0",
        // A keychain failure otherwise retries for 45 min waiting for the login
        // to unlock the keyring; tests that expect a failure close that window.
        SEVEN_DAY_KEYCHAIN_RETRY_SECONDS: "0",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

/** A private copy of the wrapper so the marker lands in the fixture's data/. */
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "seven-day-wrapper-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = path.join(dir, "logger-run.sh");
  await copyFile(SOURCE, script);
  await chmod(script, 0o755);
  return { dir, script, marker: path.join(dir, "data", "logger-last-failure.txt") };
}

/** Write an executable stub that stands in for node. */
async function stubNode(dir, body) {
  const file = path.join(dir, "fake-node");
  await writeFile(file, body);
  await chmod(file, 0o755);
  return file;
}

const brokenNode = `#!/bin/sh
echo "node: error while loading shared libraries: libsimdjson.so.36: cannot open shared object file: No such file or directory" >&2
exit 127
`;

// A node that starts but finds the login keyring locked: the failure that used
// to reach only the journal, because the old wrapper had already exec'd Node.
const lockedKeyringNode = `#!/bin/sh
if [ "$1" = "--version" ]; then echo v26.13.1; exit 0; fi
echo "keychain lookup failed (attempt 4/4): secret-tool lookup service freebuff-cli failed" >&2
echo "snapshot failed: Could not read token from keychain after 4 attempts (service=freebuff-cli, account=/home/andy/.config/manicode/credentials.json)" >&2
exit 1
`;

test("a locked keyring is recorded in the marker, not just the journal", async (t) => {
  const f = await fixture(t);
  const node = await stubNode(f.dir, lockedKeyringNode);

  const { code, stderr } = await run(f.script, {
    SEVEN_DAY_NODE: node,
  });

  assert.equal(code, 1, "an unloggable day must fail the run");
  const message = (await readFile(f.marker, "utf8")).trim().split("\t").slice(1).join("\t");
  assert.match(message, /login keyring/, "names the cause, not just the raw stderr");
  assert.match(message, /Could not read token from keychain/, "keeps the original error");
  assert.doesNotMatch(message, /reinstall nodejs/, "not misreported as a Node ABI failure");
  assert.match(stderr, /snapshot failed: Could not read token/, "the full output still reaches the journal");
});

test("waits for the keyring to reach the session bus before logging", async (t) => {
  const f = await fixture(t);
  const bin = path.join(f.dir, "bin");
  await mkdir(bin, { recursive: true });
  // A session bus that exists but has not registered the Secret Service yet —
  // the state a boot catch-up run used to log straight into.
  const busctl = path.join(bin, "busctl");
  await writeFile(busctl, "#!/bin/sh\nprintf 'NAME PID PROCESS USER CONNECTION UNIT\n:1.1 1 systemd andy :1.1 user@1000.service\n'\n");
  await chmod(busctl, 0o755);
  const node = await stubNode(f.dir, "#!/bin/sh\nexit 0\n");

  const started = Date.now();
  const { code, stderr } = await run(f.script, {
    SEVEN_DAY_NODE: node,
    SEVEN_DAY_KEYRING_WAIT_SECONDS: "2",
    SEVEN_DAY_KEYRING_POLL_SECONDS: "1",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  });
  const waited = Date.now() - started;

  assert.equal(code, 0, "a keyring that never appears must not fail the run");
  assert.ok(waited >= 1500, `the wrapper waits for the bus before running (waited ${waited}ms)`);
  assert.match(stderr, /org\.freedesktop\.secrets is still missing/);
  await assert.rejects(access(f.marker, fsConstants.F_OK), { code: "ENOENT" }, "no marker when the snapshot lands");
});

test("a keyring failure is retried before it is recorded", async (t) => {
  const f = await fixture(t);
  const counter = path.join(f.dir, "attempts.txt");
  const node = await stubNode(
    f.dir,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v26.13.1; exit 0; fi
n=0; [ -f "$COUNTER_FILE" ] && n="$(cat "$COUNTER_FILE")"
n=$((n + 1)); echo "$n" > "$COUNTER_FILE"
if [ "$n" -lt 2 ]; then
  echo "snapshot failed: Could not read token from keychain after 4 attempts" >&2
  exit 1
fi
exit 0
`,
  );

  const { code } = await run(f.script, {
    SEVEN_DAY_NODE: node,
    COUNTER_FILE: counter,
    SEVEN_DAY_KEYCHAIN_RETRY_SECONDS: "10",
  });

  assert.equal(code, 0, "the retry the keyring needed must not fail the day");
  assert.equal((await readFile(counter, "utf8")).trim(), "2", "the snapshot ran again after the keychain error");
  await assert.rejects(access(f.marker, fsConstants.F_OK), { code: "ENOENT" }, "no marker after the successful retry");
});

test("a keyring lock outlasting the old 3-attempt cap still gets logged", async (t) => {
  // 2026-11-30: the boot catch-up ran 45s after boot, the login (which unlocks
  // the keyring) came 30 min later, and the wrapper gave up after ~45s — the
  // next run only came at 09:15 the following morning, losing the day.
  const f = await fixture(t);
  const counter = path.join(f.dir, "attempts.txt");
  const node = await stubNode(
    f.dir,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v26.13.1; exit 0; fi
n=0; [ -f "$COUNTER_FILE" ] && n="$(cat "$COUNTER_FILE")"
n=$((n + 1)); echo "$n" > "$COUNTER_FILE"
if [ "$n" -lt 4 ]; then
  echo "snapshot failed: Could not read token from keychain after 4 attempts" >&2
  exit 1
fi
exit 0
`,
  );

  const { code } = await run(f.script, {
    SEVEN_DAY_NODE: node,
    COUNTER_FILE: counter,
    SEVEN_DAY_KEYCHAIN_RETRY_SECONDS: "30",
    SEVEN_DAY_SNAPSHOT_DELAY_SECONDS: "1",
  });

  assert.equal(code, 0, "the day is logged once the keyring finally unlocks");
  assert.equal((await readFile(counter, "utf8")).trim(), "4", "kept retrying past the old cap of 3");
  await assert.rejects(access(f.marker, fsConstants.F_OK), { code: "ENOENT" });
});

test("a run that gives up names the day as a documented gap", async (t) => {
  // The give-up is the one place the wrapper can still reach Node, so it writes
  // the day up as `missed-run` before recording the failure: the notice then
  // says the day is explained instead of reading like an unexplained loss.
  const f = await fixture(t);
  const gapCall = path.join(f.dir, "gap-call.txt");
  const node = await stubNode(
    f.dir,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v26.13.1; exit 0; fi
if [ "$2" = "--missed" ]; then
  printf '%s\\n' "$*" > "$GAP_CALL"
  echo "recorded 2026-12-01 as a documented gap (missed-run)"
  exit 0
fi
echo "keychain lookup failed (attempt 4/4): secret-tool lookup service freebuff-cli failed" >&2
echo "snapshot failed: Could not read token from keychain after 4 attempts" >&2
exit 1
`,
  );

  const { code, stderr } = await run(f.script, { SEVEN_DAY_NODE: node, GAP_CALL: gapCall });

  assert.equal(code, 1, "the run still fails so the operator is told");
  const message = (await readFile(f.marker, "utf8")).trim().split("\t").slice(1).join("\t");
  assert.match(message, /login keyring/, "still names the cause");
  assert.match(message, /documented gap/, "says the day is explained, not merely lost");
  assert.match(message, /recorded 2026-12-01/);
  assert.match(stderr, /documented gap/, "the journal line says it too");

  const call = await readFile(gapCall, "utf8");
  assert.match(call, /--missed --reason/, "the gap writer is called with a reason");
  assert.match(call, /login keyring/, "the reason explains what went wrong");
});

test("a give-up marker names the spent window and stays short", async (t) => {
  // The give-up marker is what the OnFailure notifier sends, so it has to read
  // as one sentence: the window ran out, and the day is explained. The retry log
  // is dropped from it — the journal has the same lines. A one-second window
  // keeps this fast; the shipped 2700s is pinned in retry-window.test.js.
  const f = await fixture(t);
  const node = await stubNode(
    f.dir,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v26.13.1; exit 0; fi
if [ "$2" = "--missed" ]; then echo "recorded 2026-12-01 as a documented gap (missed-run)"; exit 0; fi
echo "keychain lookup failed (attempt 4/4): secret-tool lookup service freebuff-cli failed" >&2
echo "snapshot failed: Could not read token from keychain after 4 attempts (service=freebuff-cli)" >&2
exit 1
`,
  );

  const started = Date.now();
  const { code, stderr } = await run(f.script, {
    SEVEN_DAY_NODE: node,
    SEVEN_DAY_KEYCHAIN_RETRY_SECONDS: "1",
    SEVEN_DAY_SNAPSHOT_DELAY_SECONDS: "1",
  });
  const elapsed = Date.now() - started;

  assert.equal(code, 1, "giving up still fails the run");
  const message = (await readFile(f.marker, "utf8")).trim().split("\t").slice(1).join("\t");
  assert.match(message, /for the whole 1s retry window/, "the attempt count is a spent deadline");
  assert.match(message, /recorded 2026-12-01 as a documented gap/, "and names the day it explained");
  assert.doesNotMatch(message, /Could not read token from keychain/, "the retry log stays in the journal");
  assert.ok(!message.includes("\n"), "one line, so a notification shows all of it");
  assert.ok(message.length < 260, `notification body stays short (${message.length} chars)`);
  assert.match(stderr, /Could not read token from keychain/, "the journal keeps the raw error");
  assert.ok(elapsed < 6000, `the window is bounded (took ${elapsed}ms)`);
});

test("a give-up that cannot write the gap says so instead of claiming one", async (t) => {
  const f = await fixture(t);
  const node = await stubNode(
    f.dir,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v26.13.1; exit 0; fi
if [ "$2" = "--missed" ]; then echo "missed-day write failed: EACCES" >&2; exit 1; fi
echo "snapshot failed: Could not read token from keychain after 4 attempts" >&2
exit 1
`,
  );

  const { code } = await run(f.script, { SEVEN_DAY_NODE: node });

  assert.equal(code, 1);
  const message = (await readFile(f.marker, "utf8")).trim().split("\t").slice(1).join("\t");
  assert.match(message, /could not be written up as a documented gap/);
  assert.match(message, /EACCES/, "keeps why the write failed");
  assert.doesNotMatch(message, /recorded .* documented gap/, "never claims a gap it did not write");
});

test("a broken shared library is recorded as an actionable marker and exit 1", async (t) => {
  const f = await fixture(t);
  const node = await stubNode(f.dir, brokenNode);

  const { code, stderr } = await run(f.script, { SEVEN_DAY_NODE: node });

  assert.equal(code, 1, "a node that cannot start must fail the run");
  const raw = await readFile(f.marker, "utf8");
  const [at, ...rest] = raw.trim().split("\t");
  assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, "marker starts with an ISO timestamp");
  const message = rest.join("\t");
  assert.match(message, /libsimdjson\.so\.36/, "keeps the original loader error");
  assert.match(message, /reinstall the nodejs package/, "says how to fix it");
  assert.match(stderr, /recorded .*logger-last-failure\.txt/, "tells the operator where the marker is");
});

test("a missing node binary gets its own hint instead of the ABI message", async (t) => {
  const f = await fixture(t);

  const { code } = await run(f.script, {
    SEVEN_DAY_NODE: path.join(f.dir, "no-such-node"),
  });

  assert.equal(code, 1);
  const message = (await readFile(f.marker, "utf8")).trim().split("\t").slice(1).join("\t");
  assert.match(message, /install nodejs or set SEVEN_DAY_NODE/);
  assert.doesNotMatch(message, /reinstall the nodejs package/, "not reported as an ABI mismatch");
});

test("a working node clears a marker left by an earlier broken run", async (t) => {
  const f = await fixture(t);
  const node = await stubNode(f.dir, "#!/bin/sh\nexit 0\n");
  await mkdir(path.dirname(f.marker), { recursive: true });
  await writeFile(f.marker, "2026-01-01T00:00:00Z\tstale failure\n");

  const { code } = await run(f.script, { SEVEN_DAY_NODE: node });

  assert.equal(code, 0);
  await assert.rejects(access(f.marker, fsConstants.F_OK), { code: "ENOENT" }, "marker must be removed");
});

test("recovery clears the marker but keeps the day-deduped history", async (t) => {
  const f = await fixture(t);
  const node = await stubNode(f.dir, brokenNode);
  const history = path.join(f.dir, "data", "logger-failures.tsv");
  await mkdir(path.dirname(history), { recursive: true });
  await writeFile(history, "2020-01-01T09:15:00Z\tan old incident\n");

  const broken = await run(f.script, { SEVEN_DAY_NODE: node });
  assert.equal(broken.code, 1);
  const before = await readFile(history, "utf8");
  assert.equal(before.trim().split("\n").length, 2, "the broken run appends today's incident");
  await readFile(f.marker, "utf8"); // the marker exists while the failure is current

  // Repair node in place: the same wrapper must now succeed.
  await writeFile(node, "#!/bin/sh\nexit 0\n");
  await chmod(node, 0o755);
  const recovered = await run(f.script, { SEVEN_DAY_NODE: node });

  assert.equal(recovered.code, 0, "a repaired node runs the logger");
  await assert.rejects(access(f.marker, fsConstants.F_OK), { code: "ENOENT" }, "the marker is cleared");
  const after = await readFile(history, "utf8");
  assert.equal(after, before, "the incident history is untouched by a successful run");
  assert.equal(new Set(after.trim().split("\n").map((line) => line.slice(0, 10))).size, 2, "still one line per day");
});

test("the failure history keeps one line per UTC day", async (t) => {
  const f = await fixture(t);
  const node = await stubNode(f.dir, brokenNode);
  const history = path.join(f.dir, "data", "logger-failures.tsv");
  await mkdir(path.dirname(history), { recursive: true });
  await writeFile(
    history,
    [
      "2020-01-01T09:15:00Z\tan old incident",
      "2020-01-02T09:15:00Z\tfirst retry",
      "2020-01-02T21:15:00Z\tlatest retry",
    ].join("\n") + "\n",
  );

  const { code } = await run(f.script, { SEVEN_DAY_NODE: node });
  assert.equal(code, 1);

  const body = (await readFile(history, "utf8")).trim();
  const lines = body.split("\n");
  const days = lines.map((line) => line.slice(0, 10));
  assert.equal(new Set(days).size, days.length, "a day never appears twice");
  assert.equal(lines.length, 3, "two older days plus today, with the retry collapsed");
  assert.match(body, /an old incident/);
  assert.match(body, /latest retry/, "the day's last message survives");
  assert.doesNotMatch(body, /first retry/, "the earlier retry on the same day is dropped");
});
