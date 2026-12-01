/**
 * The wrapper's keychain window, proved off a cold boot.
 *
 * `298a272` replaced the old 3-attempt cap with a 45-minute time box, because
 * the boot catch-up run can beat the graphical login (which unlocks the keyring)
 * by half an hour — that is how 2026-11-30 was lost. Until now only a real boot
 * could show the box working; this test stubs `secret-tool` on PATH, so the one
 * piece that actually refuses the token is the real keychain reader in
 * freebuff.js, and the wait is real wall-clock time.
 *
 * The stub keeps the Secret Service locked for a few seconds, longer than
 * snapshot.js's own 4 attempts, then hands over the token: only the wrapper's
 * window can span that, and the run must succeed without a marker.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const WRAPPER = path.join(REPO, "logger-run.sh");

const LOCK_SECONDS = 4;
const WINDOW_SECONDS = 15;

test("the retry window outlasts snapshot's own attempts and recovers when the keyring unlocks", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "seven-day-window-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const bin = path.join(dir, "bin");
  await mkdir(bin, { recursive: true });
  const calls = path.join(dir, "secret-tool-calls.txt");
  const lockStart = path.join(dir, "locked-at.txt");
  const token = "fixture-token-from-keyring";

  // A locked login keyring: the error the 11-30 run hit, for LOCK_SECONDS.
  const secretTool = path.join(bin, "secret-tool");
  await writeFile(
    secretTool,
    `#!/bin/sh
echo x >> "$CALLS_FILE"
[ -f "$LOCK_START" ] || date +%s%3N > "$LOCK_START"
start="$(cat "$LOCK_START")"
now="$(date +%s%3N)"
if [ $((now - start)) -lt ${LOCK_SECONDS * 1000} ]; then
  echo "secret-tool: The name org.freedesktop.secrets was not provided by any .service files" >&2
  exit 1
fi
printf '%s\\n' "${token}"
`,
  );
  await chmod(secretTool, 0o755);

  // The wrapper's node: only the version probe and then the real readToken().
  const runner = path.join(dir, "runner.mjs");
  await writeFile(
    runner,
    `import { readToken } from ${JSON.stringify(path.join(REPO, "freebuff.js"))};
try {
  const token = await readToken();
  process.stdout.write(token + "\\n");
  process.exit(0);
} catch (err) {
  console.error("snapshot failed: " + (err.message || err));
  process.exit(1);
}
`,
  );
  const fakeNode = path.join(dir, "fake-node");
  await writeFile(
    fakeNode,
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo v26.13.1; exit 0; fi
exec ${JSON.stringify(process.execPath)} "$RUNNER" "$@"
`,
  );
  await chmod(fakeNode, 0o755);

  // The wrapper is copied so its marker lives in the fixture, never in data/.
  const script = path.join(dir, "logger-run.sh");
  await copyFile(WRAPPER, script);
  await chmod(script, 0o755);
  const marker = path.join(dir, "data", "logger-last-failure.txt");

  const started = Date.now();
  const result = await new Promise((resolve, reject) => {
    const child = spawn(script, [], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        SEVEN_DAY_NODE: fakeNode,
        RUNNER: runner,
        CALLS_FILE: calls,
        LOCK_START: lockStart,
        // One attempt per wrapper try, so only the wrapper's window spans the lock.
        FREEBUFF_KEYCHAIN_ATTEMPTS: "1",
        FREEBUFF_KEYCHAIN_RETRY_DELAY_MS: "0",
        SEVEN_DAY_KEYRING_WAIT_SECONDS: "0",
        SEVEN_DAY_SNAPSHOT_DELAY_SECONDS: "1",
        SEVEN_DAY_KEYCHAIN_RETRY_SECONDS: String(WINDOW_SECONDS),
        FREEBUFF_TOKEN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  const elapsed = Date.now() - started;

  assert.equal(result.code, 0, `the day is logged once the keyring unlocks (stderr: ${result.stderr})`);
  assert.ok(
    elapsed >= LOCK_SECONDS * 1000,
    `the wrapper waited out the lock rather than giving up (waited ${elapsed}ms)`,
  );
  assert.ok(elapsed < WINDOW_SECONDS * 1000, `and recovered inside its window (waited ${elapsed}ms)`);

  // Snapshot's own 4 attempts are not what spanned the lock: the wrapper went
  // back to the keychain several times, one failed lookup per retry.
  const attempts = (await readFile(calls, "utf8")).trim().split("\n").length;
  assert.ok(attempts >= 3, `kept retrying the keychain across the lock (${attempts} lookups)`);
  assert.match(result.stderr, /keychain unavailable \(attempt 2\)/, "the journal shows the retries");
  assert.match(result.stderr, /for up to 15s after start/, "and the window it is bounded by");

  await assert.rejects(access(marker, fsConstants.F_OK), { code: "ENOENT" }, "no failure marker");
});
