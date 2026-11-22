/**
 * notify-failure.sh: what the systemd OnFailure hook runs.
 *
 * The marker written by logger-run.sh is the notification's only input, so the
 * test pins three things: the message is the marker text after the timestamp
 * (tabs included, not just the first field), a notifier that cannot run falls
 * back to stderr/the journal, and a missing marker still says where to look.
 * The script always exits 0 — a notifier that failed could fail-loop the unit.
 *
 * The script is copied into a temp directory so $DIR (and therefore the marker
 * under data/) stays in the fixture, never in the real data directory.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SOURCE = new URL("../notify-failure.sh", import.meta.url).pathname;
const TITLE = "Freebuff 7-day logger failed";

/** Run the copy with a controlled environment; never throws on a non-zero exit. */
function run(script, env, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(script, args, {
      env: { ...process.env, ...env },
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

/** A private copy of the notifier so the marker lands in the fixture's data/. */
async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "seven-day-notify-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const script = path.join(dir, "notify-failure.sh");
  await copyFile(SOURCE, script);
  await chmod(script, 0o755);
  return { dir, script, marker: path.join(dir, "data", "logger-last-failure.txt") };
}

async function writeMarker(marker, line) {
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(marker, line);
}

/** A stub notifier that records each argument on its own line. */
async function stubNotifier(dir) {
  const file = path.join(dir, "notifier");
  const args = path.join(dir, "args.txt");
  await writeFile(file, `#!/bin/sh\nprintf '%s\\n' "$@" > "$ARGS_FILE"\n`);
  await chmod(file, 0o755);
  return { file, args };
}

test("sends the marker message at critical urgency, keeping tabs", async (t) => {
  const f = await fixture(t);
  const { file, args } = await stubNotifier(f.dir);
  const message = "Node cannot start: libsimdjson.so.36\t— reinstall the nodejs package";
  await writeMarker(f.marker, `2026-11-19T21:15:03Z\t${message}\n`);

  const { code } = await run(f.script, {
    SEVEN_DAY_NOTIFY_BIN: file,
    ARGS_FILE: args,
  });

  assert.equal(code, 0);
  const argv = (await readFile(args, "utf8")).trim().split("\n");
  assert.deepEqual(argv.slice(0, 5), ["-u", "critical", "-a", "freebuff", TITLE]);
  assert.equal(argv[5], message, "the whole message after the first tab is passed through");
});

test("retries while the desktop notifier is still starting at boot", async (t) => {
  const f = await fixture(t);
  const { file, args } = await stubNotifier(f.dir);
  const count = path.join(f.dir, "count");
  const message = "Node cannot start: a missing shared library";
  await writeMarker(f.marker, `2026-11-19T21:15:03Z\t${message}\n`);
  // Fail the first call the way a boot-time D-Bus race does, then succeed.
  await writeFile(
    file,
    `#!/bin/sh\nn=0\n[ -f "$COUNT_FILE" ] && n=$(cat "$COUNT_FILE")\nn=$((n + 1))\necho "$n" > "$COUNT_FILE"\n` +
      `if [ "$n" -eq 1 ]; then\n  echo "Failed to show notification: ServiceUnknown" >&2\n  exit 1\nfi\n` +
      `printf '%s\\n' "$@" > "$ARGS_FILE"\n`,
  );
  await chmod(file, 0o755);

  const { code, stderr } = await run(f.script, {
    SEVEN_DAY_NOTIFY_BIN: file,
    ARGS_FILE: args,
    COUNT_FILE: count,
    SEVEN_DAY_NOTIFY_DELAY_SECONDS: "0",
  });

  assert.equal(code, 0);
  assert.equal((await readFile(count, "utf8")).trim(), "2", "the send is retried once");
  assert.equal(stderr, "", "a retried send never reaches the journal fallback");
  const argv = (await readFile(args, "utf8")).trim().split("\n");
  assert.equal(argv[5], message, "the retried send carries the same message");
});

test("a notifier that cannot run falls back to stderr and still exits 0", async (t) => {
  const f = await fixture(t);
  const message = "Node cannot start: a missing shared library";
  await writeMarker(f.marker, `2026-11-19T21:15:03Z\t${message}\n`);

  const { code, stderr } = await run(f.script, {
    SEVEN_DAY_NOTIFY_BIN: path.join(f.dir, "no-such-notifier"),
  });

  assert.equal(code, 0, "the OnFailure service must not fail-loop");
  assert.match(stderr, new RegExp(TITLE));
  assert.match(stderr, /a missing shared library/, "the reason reaches the journal");
});

test("--print shows the exact notification text without sending it", async (t) => {
  const f = await fixture(t);
  const { file, args } = await stubNotifier(f.dir);
  await writeMarker(f.marker, "2026-11-19T21:15:03Z\tNode cannot start: preview me\n");

  const printed = await run(
    f.script,
    { SEVEN_DAY_NOTIFY_BIN: file, ARGS_FILE: args },
    ["--print"],
  );

  assert.equal(printed.code, 0);
  assert.equal(printed.stdout, `${TITLE}: Node cannot start: preview me\n`);
  assert.equal(printed.stderr, "");
  await assert.rejects(readFile(args, "utf8"), "the notifier must not be invoked");

  // Preview also works where no notifier exists at all, and still explains
  // what to look at when the marker is gone.
  await rm(f.marker);
  const missing = await run(
    f.script,
    { SEVEN_DAY_NOTIFY_BIN: path.join(f.dir, "no-such-notifier") },
    ["--print"],
  );

  assert.equal(missing.code, 0);
  assert.match(missing.stdout, /journalctl --user -u 7dayreport-log\.service/);
});

test("a missing marker still identifies the run to investigate", async (t) => {
  const f = await fixture(t);
  const { file, args } = await stubNotifier(f.dir);

  const { code } = await run(f.script, {
    SEVEN_DAY_NOTIFY_BIN: file,
    ARGS_FILE: args,
  });

  assert.equal(code, 0);
  const argv = (await readFile(args, "utf8")).trim().split("\n");
  assert.match(argv[5], /journalctl --user -u 7dayreport-log\.service/, "points at the unit journal");
});
