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

const { getProjects, markProjectsExport, exportDiff, diffExport } = await import("../projects.js");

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
