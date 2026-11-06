/**
 * The "changed since export" marker: classification, absence, and a real
 * mark → rescan → diff round trip on a fixture PROJECTS_ROOT.
 *
 * projects.js reads PROJECTS_ROOT at import time, so the fixture root is
 * created and the module imported dynamically below rather than up top.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const root = await mkdtemp(path.join(os.tmpdir(), "seven-day-export-"));
const markerFile = path.join(await mkdtemp(path.join(os.tmpdir(), "seven-day-marker-")), "marker.json");
process.env.PROJECTS_ROOT = root;

const { getProjects, markProjectsExport, exportDiff, diffExport, diffSnapshot, newestSnapshot } = await import("../projects.js");

/** A project row shaped like a scan result (only the compared fields matter). */
const row = (name, { files = 1, activityDate = "2026-11-01", kind = "git", commits = 1, branch = "main", dirty = 0 } = {}) => ({
  name,
  files,
  activityDate,
  kind,
  git: kind === "git" ? { commits, branch, dirty } : null,
});

test("diffExport classifies added, changed and removed projects", () => {
  const marker = {
    exportedAt: "2026-11-05T00:00:00.000Z",
    projects: [
      { name: "alpha", files: 3, activityDate: "2026-11-01", commits: 1, branch: "main", dirty: 0 },
      { name: "beta", files: 0, activityDate: null, commits: null, branch: null, dirty: null },
      { name: "gone", files: 0, activityDate: "2026-10-01", commits: null, branch: null, dirty: null },
    ],
  };

  const diff = diffExport(
    [
      row("alpha", { files: 3, commits: 4, dirty: 2 }),
      row("beta", { files: 0, activityDate: "2026-11-06", kind: "dir" }),
      row("gamma"),
    ],
    marker,
  );

  assert.equal(diff.exportedAt, marker.exportedAt);
  assert.deepEqual(diff.added, ["gamma"]);
  assert.deepEqual(diff.removed, ["gone"]);
  assert.deepEqual(
    diff.changed.map((c) => c.name).sort(),
    ["alpha", "beta"],
  );
  // One field string per fact that moved, with both values visible.
  assert.deepEqual(diff.changed.find((c) => c.name === "alpha").fields, ["commits 1→4", "uncommitted 0→2"]);
  assert.deepEqual(diff.changed.find((c) => c.name === "beta").fields, ["activity —→2026-11-06"]);
});

test("diffExport leaves out the project the page lives in", () => {
  const marker = {
    exportedAt: "2026-11-06T00:00:00.000Z",
    host: "dashboard",
    projects: [
      { name: "dashboard", files: 4, activityDate: "2026-11-05", commits: 13, branch: "main", dirty: 0 },
      { name: "alpha", files: 3, activityDate: "2026-11-01", commits: 1, branch: "main", dirty: 0 },
    ],
  };

  // Writing the page bumps the host's own files/commits/dirty: not progress.
  const diff = diffExport(
    [row("dashboard", { files: 5, commits: 14, dirty: 1 }), row("alpha", { files: 3, commits: 2 })],
    marker,
  );
  assert.equal(diff.host, "dashboard");
  assert.deepEqual(diff.changed.map((c) => c.name), ["alpha"]);
  assert.deepEqual(diff.changed[0].fields, ["commits 1→2"]);

  // The host vanishing is not a removal either — it is still the same page.
  const withoutHost = diffExport([row("alpha", { files: 3 })], marker);
  assert.deepEqual(withoutHost.removed, []);
  assert.deepEqual(withoutHost.changed, []);
});

test("the exported page names nested repos", async () => {
  const { renderProjectsPage } = await import("../export-projects.js");
  const page = renderProjectsPage({
    counts: { total: 2, active7d: 2, withDocs: 2, git: 2, archived: 0 },
    projects: [
      {
        name: "outer",
        description: "wrapper",
        status: "active",
        kind: "git",
        activityDate: "2026-11-01",
        docs: [],
        git: { branch: "main", commits: 3, dirty: 0 },
        nestedRepos: ["inner"],
      },
      {
        name: "many",
        description: "three inside",
        status: "active",
        kind: "git",
        activityDate: "2026-11-02",
        docs: [],
        git: { branch: "main", commits: 1, dirty: 0 },
        nestedRepos: ["a", "b", "c"],
      },
    ],
  });
  assert.match(page, /nested repo inner/);
  assert.match(page, /nested repos a, b \+1/);
});

test("the exported page records what moved since the previous export", async () => {
  const { renderProjectsPage } = await import("../export-projects.js");
  const data = {
    counts: { total: 1, active7d: 1, withDocs: 1, git: 1, archived: 0 },
    projects: [
      {
        name: "outer",
        description: "wrapper",
        status: "active",
        kind: "git",
        activityDate: "2026-11-01",
        docs: [],
        git: { branch: "main", commits: 2, dirty: 0 },
        nestedRepos: [],
      },
    ],
  };
  const since = {
    exportedAt: "2026-11-06T00:54:00.000Z",
    host: "outer",
    added: ["fresh"],
    removed: ["gone"],
    changed: [{ name: "other", fields: ["commits 1→2", "uncommitted 0→1"] }],
  };

  const page = renderProjectsPage(data, { since });
  assert.match(page, /SINCE THE 2026-11-06 00:54 EXPORT: other \(commits 1→2, uncommitted 0→1\) · fresh new · 1 gone/);

  const clean = renderProjectsPage(data, { since: { ...since, added: [], removed: [], changed: [] } });
  assert.match(clean, /SINCE THE 2026-11-06 00:54 EXPORT: NOTHING MOVED/);

  // The first export has no baseline to report, so it says nothing at all.
  assert.ok(!renderProjectsPage(data).includes("SINCE THE"));
});

test("the exported page also records the newest snapshot baseline", async () => {
  const { renderProjectsPage } = await import("../export-projects.js");
  const data = {
    counts: { total: 1, active7d: 1, withDocs: 0, git: 1, archived: 0 },
    projects: [
      {
        name: "outer",
        description: "wrapper",
        status: "active",
        kind: "git",
        activityDate: "2026-11-01",
        docs: [],
        git: { branch: "main", commits: 3, dirty: 0 },
        nestedRepos: [],
      },
    ],
  };
  const snapshot = {
    day: "2026-11-04",
    added: ["fresh"],
    removed: [],
    changed: [{ name: "outer", fields: ["commits 1→3"] }],
  };

  assert.match(
    renderProjectsPage(data, { snapshot }),
    /SINCE THE 2026-11-04 SNAPSHOT: outer \(commits 1→3\) · fresh new/,
  );
  assert.match(
    renderProjectsPage(data, { snapshot: { day: "2026-11-04", added: [], removed: [], changed: [] } }),
    /SINCE THE 2026-11-04 SNAPSHOT: NOTHING MOVED/,
  );
  // No snapshot captured yet: no line, not a claim of "nothing moved".
  assert.ok(!renderProjectsPage(data).includes("SNAPSHOT"));

  // Both baselines can appear at once, export first.
  const both = renderProjectsPage(data, {
    since: { exportedAt: "2026-11-05T09:00:00.000Z", added: [], removed: [], changed: [] },
    snapshot,
  });
  assert.ok(both.indexOf("EXPORT:") < both.indexOf("SNAPSHOT:"));
});

test("diffSnapshot compares a scan against a daily snapshot row", () => {
  const scan = [
    { ...row("alpha", { commits: 4, files: 3 }), status: "active", docs: [{ done: 2, open: 1 }] },
    { ...row("fresh"), status: "active", docs: [] },
  ];
  const snapshot = {
    day: "2026-11-04",
    projects: [
      { name: "alpha", status: "active", commits: 1, files: 2, done: 1, open: 1 },
      { name: "gone", status: "active", commits: 0, files: 1, done: 0, open: 0 },
    ],
  };

  assert.equal(diffSnapshot(scan, null), null);
  assert.equal(diffSnapshot(scan, { day: "2026-11-04" }), null);

  const diff = diffSnapshot(scan, snapshot);
  assert.equal(diff.day, "2026-11-04");
  assert.deepEqual(diff.added, ["fresh"]);
  assert.deepEqual(diff.removed, ["gone"]);
  assert.deepEqual(
    diff.changed,
    [{ name: "alpha", fields: ["commits 1→4", "files 2→3", "done 1→2"] }],
  );

  // Newest day wins regardless of insertion order.
  const history = new Map([
    ["2026-11-01", { day: "2026-11-01" }],
    ["2026-11-05", { day: "2026-11-05" }],
    ["2026-11-03", { day: "2026-11-03" }],
  ]);
  assert.equal(newestSnapshot(history).day, "2026-11-05");
  assert.equal(newestSnapshot(new Map()), null);
});

test("a page differing only by its clock counts as unchanged", async () => {
  const { renderProjectsPage, samePage } = await import("../export-projects.js");
  const page = renderProjectsPage({
    counts: { total: 1, active7d: 1, withDocs: 0, git: 1, archived: 0 },
    projects: [
      {
        name: "outer",
        description: "wrapper",
        status: "active",
        kind: "git",
        activityDate: "2026-11-01",
        docs: [],
        git: { branch: "main", commits: 1, dirty: 0 },
        nestedRepos: [],
      },
    ],
  });
  const later = page.replace(/GENERATED<br><strong>[^<]*<\/strong>/, "GENERATED<br><strong>2030-01-01 00:00</strong>");
  assert.ok(samePage(page, later));
  assert.ok(!samePage(page, page.replace("1 GIT REPOS", "2 GIT REPOS")));
  assert.ok(!samePage(null, page));
});

test("diffExport treats a missing or malformed marker as unknown, not unchanged", () => {
  assert.equal(diffExport([row("alpha")], null), null);
  assert.equal(diffExport([row("alpha")], {}), null);
  assert.equal(diffExport([row("alpha")], { exportedAt: "2026-11-05T00:00:00.000Z" }), null);
  assert.equal(diffExport([row("alpha")], { exportedAt: "2026-11-05T00:00:00.000Z", projects: [] }).added[0], "alpha");
});

test("mark → rescan → diff round trip on a real fixture root", async () => {
  try {
    // alpha: a git repo with one commit. beta: a plain directory.
    const alpha = path.join(root, "alpha");
    await mkdir(alpha, { recursive: true });
    await writeFile(path.join(alpha, "README.md"), "# alpha\n\nFixture repo.\n");
    const git = (...args) =>
      execFileSync("git", args, { cwd: alpha, stdio: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e" } });
    git("init", "-q", "-b", "main");
    git("add", "README.md");
    git("commit", "-qm", "first");

    const beta = path.join(root, "beta");
    await mkdir(beta);
    await writeFile(path.join(beta, "NOTES.md"), "# beta\n");

    const before = await getProjects({ force: true });
    assert.deepEqual(before.projects.map((p) => p.name).sort(), ["alpha", "beta"]);

    const marker = await markProjectsExport(before.projects, markerFile);
    assert.equal(marker.projects.length, 2);
    assert.deepEqual(await exportDiff(before.projects, markerFile), {
      exportedAt: marker.exportedAt,
      host: null,
      added: [],
      removed: [],
      changed: [],
    });

    // Move things: a commit, a new file in beta, and a new project.
    await writeFile(path.join(alpha, "SECOND.md"), "second\n");
    git("add", "SECOND.md");
    git("commit", "-qm", "second");
    await writeFile(path.join(beta, "MORE.md"), "more\n");
    await mkdir(path.join(root, "gamma"));
    await writeFile(path.join(root, "gamma", "README.md"), "# gamma\n");

    const after = await getProjects({ force: true });
    const diff = await exportDiff(after.projects, markerFile);
    assert.deepEqual(diff.added, ["gamma"]);
    assert.deepEqual(diff.removed, []);
    const alphaDiff = diff.changed.find((c) => c.name === "alpha");
    assert.ok(alphaDiff, "alpha's commit count moved");
    assert.match(alphaDiff.fields.join(" "), /commits 1→2/);
    assert.match(diff.changed.find((c) => c.name === "beta").fields.join(" "), /files 1→2/);

    // Re-marking resets the baseline; deleting a project then shows as removed.
    await markProjectsExport(after.projects, markerFile);
    await rm(path.join(root, "gamma"), { recursive: true, force: true });
    const last = await exportDiff((await getProjects({ force: true })).projects, markerFile);
    assert.deepEqual(last.removed, ["gamma"]);
    assert.deepEqual(last.added, []);
    assert.deepEqual(last.changed, []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(path.dirname(markerFile), { recursive: true, force: true });
  }
});
