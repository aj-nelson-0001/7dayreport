/**
 * Contract test for the dashboard server's two JSON routes.
 *
 * Boots the real server.js as a child process on a free port against a
 * throwaway PROJECTS_ROOT, so the assertions cover the code the dashboard
 * actually runs: /api/projects caching + shape, and /api/report's
 * {report, cache:{builtAt, ageMs}} contract (ageMs 0 when the build just ran,
 * > 0 when a cached copy is served, reset by ?force=1).
 *
 * The report build reads live Freebuff credentials; where those are missing
 * the route answers 502 and that half of the test skips rather than failing.
 *
 * Zero npm dependencies: node:test + node:assert.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Ask the OS for an unused port, then hand it to the child. */
async function freePort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function get(port, pathname) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`);
  const text = await res.text();
  return { status: res.status, json: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null, text };
}

async function waitForServer(port, child) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})`);
    try {
      const res = await get(port, "/api/projects");
      if (res.status === 200) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become ready within 15s");
}

test("server report + projects contract", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "seven-day-projects-"));
  const port = await freePort();
  let child;

  await mkdir(path.join(root, "alpha"));
  await writeFile(path.join(root, "alpha", "README.md"), "# alpha\n");
  execFileSync("git", ["init", "-q"], { cwd: path.join(root, "alpha") });
  execFileSync("git", ["add", "README.md"], { cwd: path.join(root, "alpha") });
  execFileSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-qm", "first"],
    { cwd: path.join(root, "alpha") },
  );

  await mkdir(path.join(root, "beta"));
  await writeFile(path.join(root, "beta", "NOTES.md"), "# beta\n");

  try {
    child = spawn(process.execPath, ["server.js"], {
      cwd: REPO,
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", PROJECTS_ROOT: root, REPORT_CACHE_MS: "30000" },
      stdio: "ignore",
    });
    await waitForServer(port, child);

    await t.test("/api/projects reports the fixture's repos and plain directories", async () => {
      const { status, json } = await get(port, "/api/projects?force=1");
      assert.equal(status, 200);
      assert.deepEqual(json.counts, {
        total: 2,
        git: 1,
        dirs: 1,
        active7d: 2,
        archived: 0,
        withDocs: 2,
      });
      assert.match(json.generatedAt, /^\d{4}-\d{2}-\d{2}T/);

      const alpha = json.projects.find((p) => p.name === "alpha");
      const beta = json.projects.find((p) => p.name === "beta");
      assert.equal(alpha.kind, "git");
      assert.equal(alpha.git.commits, 1);
      assert.equal(alpha.git.lastCommitSubject, "first");

      // A directory that only lives inside another repo must not borrow its facts.
      assert.equal(beta.kind, "dir");
      assert.ok(!beta.git, "plain directory carries no git facts");
    });

    await t.test("/api/projects serves the cached scan until force=1", async () => {
      const first = await get(port, "/api/projects?force=1");
      const cached = await get(port, "/api/projects");
      assert.equal(cached.json.generatedAt, first.json.generatedAt, "second read is the cached payload");

      await writeFile(path.join(root, "beta", "SECOND.md"), "more\n");
      const forced = await get(port, "/api/projects?force=1");
      assert.notEqual(forced.json.generatedAt, first.json.generatedAt, "force re-scans");
      assert.equal(forced.json.projects.find((p) => p.name === "beta").files, 2);
    });

    await t.test("/api/report reports cache age and resets it on force=1", async (t2) => {
      const cold = await get(port, "/api/report?force=1");
      if (cold.status !== 200) {
        t2.skip(`live Freebuff report unavailable here (HTTP ${cold.status})`);
        return;
      }
      assert.ok(cold.json.report, "report payload present");
      // ageMs is Date.now() - build time, so a just-built copy reads 0-2 ms, not
      // a guaranteed 0: what matters is fresh, not exactly zero.
      assert.ok(cold.json.cache.ageMs < 1000, `forced build is fresh (${cold.json.cache.ageMs} ms)`);
      assert.match(cold.json.cache.builtAt, /^\d{4}-\d{2}-\d{2}T/);

      await new Promise((r) => setTimeout(r, 25));
      const cached = await get(port, "/api/report");
      assert.equal(cached.json.cache.builtAt, cold.json.cache.builtAt, "same build served from cache");
      assert.ok(cached.json.cache.ageMs > 0, "age grows while cached");
      assert.deepEqual(cached.json.report, cold.json.report, "cached body equals built body");

      const forced = await get(port, "/api/report?force=1");
      assert.notEqual(forced.json.cache.builtAt, cold.json.cache.builtAt, "force rebuilds");
      assert.ok(forced.json.cache.ageMs < 1000, `forced rebuild is fresh (${forced.json.cache.ageMs} ms)`);
    });
  } finally {
    child?.kill();
    await rm(root, { recursive: true, force: true });
  }
});

test("the CLI and the export route emit the same page", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seven-day-parity-"));
  const state = await mkdtemp(path.join(tmpdir(), "seven-day-parity-state-"));
  const port = await freePort();
  let child;

  try {
    // One repo with one commit, plus a repo nested inside it, so the rows,
    // the ordering and the nested label are all compared.
    const alpha = path.join(root, "alpha");
    await mkdir(path.join(alpha, "inner"), { recursive: true });
    await writeFile(path.join(alpha, "README.md"), "# alpha\n\nFixture repo.\n");
    execFileSync("git", ["init", "-q"], { cwd: alpha });
    execFileSync("git", ["add", "README.md"], { cwd: alpha });
    execFileSync(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-qm", "first"],
      { cwd: alpha },
    );
    await writeFile(path.join(alpha, "inner", "README.md"), "# inner\n");
    execFileSync("git", ["init", "-q"], { cwd: path.join(alpha, "inner") });

    const cliPage = path.join(state, "cli.html");
    const cliEnv = {
      ...process.env,
      PROJECTS_ROOT: root,
      PROJECTS_EXPORT_PAGE: cliPage,
      PROJECTS_EXPORT_MARKER: path.join(state, "cli-marker.json"),
      // No daily snapshot file, so the page has a fixed set of baselines.
      SEVEN_DAY_PROJECTS_HISTORY_FILE: path.join(state, "no-such-history.jsonl"),
    };
    const cli = (encoding) =>
      execFileSync(process.execPath, ["export-projects.js"], {
        cwd: REPO,
        env: cliEnv,
        stdio: "pipe",
        ...(encoding ? { encoding } : {}),
      });
    cli();
    const fromCli = await readFile(cliPage, "utf8");
    assert.match(fromCli, /nested repo inner/);

    // A second CLI run with nothing changed must leave the page untouched.
    const rerun = cli("utf8");
    assert.match(rerun, /already says everything/);
    assert.equal(await readFile(cliPage, "utf8"), fromCli);

    const routePage = path.join(state, "route.html");
    const routeMarker = path.join(state, "route-marker.json");
    child = spawn(process.execPath, ["server.js"], {
      cwd: REPO,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        PROJECTS_ROOT: root,
        PROJECTS_EXPORT_PAGE: routePage,
        PROJECTS_EXPORT_MARKER: routeMarker,
        SEVEN_DAY_PROJECTS_HISTORY_FILE: path.join(state, "no-such-history.jsonl"),
        REPORT_CACHE_MS: "30000",
      },
      stdio: "ignore",
    });
    await waitForServer(port, child);
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/export`, { method: "POST" });
    assert.equal(res.status, 200);

    // The two clocks and the "since" line (the route has a baseline, the CLI
    // did not) differ by design; everything else must be byte-identical, or
    // the route has drifted from the page the CLI writes.
    const normalize = (html) =>
      html
        .replace(/GENERATED<br><strong>[^<]+<\/strong>/, "GENERATED<br><strong>T</strong>")
        .replace(/<div class="since">[\s\S]*?<\/div>\n?/, "");
    assert.equal(normalize(await readFile(routePage, "utf8")), normalize(fromCli));

    const cliMarker = JSON.parse(await readFile(path.join(state, "cli-marker.json"), "utf8"));
    const route = JSON.parse(await readFile(routeMarker, "utf8"));
    assert.deepEqual(route.projects, cliMarker.projects);
    assert.equal(route.host, cliMarker.host);
  } finally {
    child?.kill();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});

test("export route writes the page and leaves the diff empty", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seven-day-export-"));
  const state = await mkdtemp(path.join(tmpdir(), "seven-day-export-state-"));
  const port = await freePort();
  let child;

  try {
    // alpha is a repo, and the page is written inside it: the export dirties
    // alpha's own counts, which is exactly the churn the diff must not report.
    const alpha = path.join(root, "alpha");
    await mkdir(alpha);
    await writeFile(path.join(alpha, "README.md"), "# alpha\n\nFixture repo.\n");
    execFileSync("git", ["init", "-q"], { cwd: alpha });
    execFileSync("git", ["add", "README.md"], { cwd: alpha });
    execFileSync(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-qm", "first"],
      { cwd: alpha },
    );

    const page = path.join(alpha, "projects.html");
    const marker = path.join(state, "projects-export.json");
    child = spawn(process.execPath, ["server.js"], {
      cwd: REPO,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        PROJECTS_ROOT: root,
        PROJECTS_EXPORT_PAGE: page,
        PROJECTS_EXPORT_MARKER: marker,
        SEVEN_DAY_PROJECTS_HISTORY_FILE: path.join(state, "no-such-history.jsonl"),
        REPORT_CACHE_MS: "30000",
      },
      stdio: "ignore",
    });
    await waitForServer(port, child);

    const res = await fetch(`http://127.0.0.1:${port}/api/projects/export`, { method: "POST" });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.host, "alpha");
    assert.equal(body.projects, 1);

    const html = await readFile(page, "utf8");
    assert.equal(body.bytes, Buffer.byteLength(html), "reported size is the file on disk");
    assert.match(html, /alpha/);
    assert.equal(JSON.parse(await readFile(marker, "utf8")).host, "alpha");

    // The JSON copy beside the page carries the same facts.
    const jsonCopy = path.join(alpha, "projects.json");
    const copy = await readFile(jsonCopy, "utf8");
    const facts = JSON.parse(copy);
    assert.equal(facts.host, "alpha");
    assert.equal(facts.counts.total, 1);
    assert.equal(facts.projects[0].name, "alpha");
    assert.equal(facts.since, null, "a first export has no baseline");
    assert.equal(facts.snapshot, null, "and no snapshot history was pinned");

    // Exporting again with nothing to report must not rewrite the page or move
    // the baseline: a tracked projects.html is not dirtied by a repeat export.
    const marked = await readFile(marker, "utf8");
    const again = await (await fetch(`http://127.0.0.1:${port}/api/projects/export`, { method: "POST" })).json();
    assert.equal(again.unchanged, true);
    assert.equal(again.wrote, null);
    assert.equal(again.exportedAt, body.exportedAt);
    assert.equal(await readFile(page, "utf8"), html, "page bytes unchanged");
    assert.equal(await readFile(marker, "utf8"), marked, "baseline unchanged");
    assert.equal(await readFile(jsonCopy, "utf8"), copy, "JSON copy untouched on a no-op");

    // The page is now untracked inside alpha, and alpha is the page's host:
    // the very next load must still say nothing moved.
    const after = await get(port, "/api/projects?force=1");
    assert.equal(after.json.export.host, "alpha");
    assert.deepEqual(after.json.export.added, []);
    assert.deepEqual(after.json.export.changed, []);
    assert.deepEqual(after.json.export.removed, []);
    // The page and its JSON copy are both new inside alpha.
    assert.equal(after.json.projects.find((p) => p.name === "alpha").git.dirty, 2, "the write really dirtied alpha");

    // The movement view is rendered on demand: no snapshot row here, so it
    // says so rather than 404ing or writing a file.
    const moved = await fetch(`http://127.0.0.1:${port}/api/projects/moved`);
    assert.equal(moved.status, 200);
    assert.match(moved.headers.get("content-type"), /text\/html/);
    assert.match(await moved.text(), /NO SNAPSHOT YET/);
  } finally {
    child?.kill();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});

test("the moved route renders the snapshot diff without writing a file", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "seven-day-moved-"));
  const state = await mkdtemp(path.join(tmpdir(), "seven-day-moved-state-"));
  const port = await freePort();
  let child;

  try {
    const alpha = path.join(root, "alpha");
    await mkdir(alpha);
    await writeFile(path.join(alpha, "README.md"), "# alpha\n\nFixture repo.\n");
    execFileSync("git", ["init", "-q"], { cwd: alpha });
    execFileSync("git", ["add", "README.md"], { cwd: alpha });
    execFileSync(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=test", "commit", "-qm", "first"],
      { cwd: alpha },
    );

    const history = path.join(state, "history.jsonl");
    await writeFile(
      history,
      JSON.stringify({
        day: "2026-11-01",
        projects: [
          { name: "alpha", commits: 0, files: 0, done: 0, open: 0, status: "active" },
          { name: "gone", commits: null, files: 0, done: 0, open: 0, status: "dormant" },
        ],
      }) + "\n",
    );

    child = spawn(process.execPath, ["server.js"], {
      cwd: REPO,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        PROJECTS_ROOT: root,
        PROJECTS_EXPORT_PAGE: path.join(state, "page.html"),
        PROJECTS_EXPORT_MARKER: path.join(state, "marker.json"),
        SEVEN_DAY_PROJECTS_HISTORY_FILE: history,
      },
      stdio: "ignore",
    });
    await waitForServer(port, child);

    const moved = await get(port, "/api/projects/moved");
    assert.equal(moved.status, 200);
    assert.match(moved.text, /WHAT MOVED/);
    assert.match(moved.text, /SINCE THE 2026-11-01 SNAPSHOT: 2 PROJECTS MOVED/);
    assert.match(moved.text, /alpha[\s\S]*?commits 0→1/);
    assert.match(moved.text, /gone/);
    // A view, not an export: nothing is written into the scanned tree.
    assert.deepEqual(await readdir(root), ["alpha"]);
  } finally {
    child?.kill();
    await rm(root, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  }
});
