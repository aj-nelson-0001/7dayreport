/**
 * logger-run.sh: the preflight that runs before Node.
 *
 * Node can fail to start at all (a package upgrade swapped libsimdjson.so.36
 * for .so.37 and left nodejs linked against the old soname), so a check inside
 * snapshot.js can never report it. These tests point SEVEN_DAY_NODE at fake
 * binaries and assert the wrapper's three outcomes: actionable marker + exit 1
 * for a broken shared library, a different hint when the binary is missing,
 * and a clean marker-clearing run when Node works.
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
      env: { ...process.env, SEVEN_DAY_PREFLIGHT_ATTEMPTS: "1", ...env },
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
