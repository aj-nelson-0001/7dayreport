/**
 * Project progress scanner for the 7-day report dashboard.
 *
 * Zero npm dependencies — Node built-ins only.
 *
 * For every project directory under PROJECTS_ROOT (default ~/Projects) it
 * gathers two kinds of truth:
 *
 *   1. Git/filesystem facts — branch, uncommitted-file count, commit count,
 *      last commit date + subject, recent commit subjects, newest file.
 *      Directories without git report file counts and newest-file dates.
 *
 *   2. Progress docs — the project's own planning files (README, PROGRESS,
 *      TODO, ROADMAP, BACKLOG, SUGFS, NOTES, CHANGELOG…): a description
 *      paragraph, checkbox done/open counts, and the bullet items under
 *      progress-ish headings (Done / In progress / Blocked / Backlog…).
 *
 * Everything is derived mechanically from what's on disk — no field is
 * invented. A project with no docs simply shows no doc summary; a repo with
 * no commits says so. Status (active/recent/dormant/archived) is derived
 * from activity dates and naming/markers, never asserted by anyone.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const execFileAsync = promisify(execFile);

const ROOT = process.env.PROJECTS_ROOT || path.join(os.homedir(), "Projects");
const CACHE_MS = Number(process.env.PROJECTS_CACHE_MS || 60000);
const GIT_TIMEOUT_MS = 5000;
const SCAN_CONCURRENCY = 6;

const MAX_DOCS_PER_PROJECT = 3;
const MAX_HEADINGS_PER_DOC = 8;
const MAX_ITEMS_PER_HEADING = 4;
const DESC_CAP = 220;

// A repo with at most this many commits answers count / newest / first from a
// single git log walk (~50 bytes a commit); longer histories get exact queries.
const HISTORY_CAP = 5000;

const SKIP_DIRS = new Set([
  ".git", "node_modules", "target", "dist", "build", "__pycache__",
  ".venv", "venv", ".cache", ".next", ".turbo", ".output",
]);

// Ordered by how likely the file is to describe progress, not alphabetical.
const DOC_PATTERNS = [
  /progress/i, /todo/i, /roadmap/i, /backlog/i, /sugfs/i,
  /^readme/i, /changelog/i, /notes/i, /status/i,
];

const ARCHIVE_NAME_RE = /(?:^|[-_])\d{4}-\d{2}-\d{2}(?:[-_]|$)/;
const ARCHIVE_TEXT_RE = /\b(archived|deprecated|unmaintained|no longer maintained)\b/i;
const ARCHIVE_COMMIT_RE = /\b(unmaintained|archived|deprecat)/i;

// ---------- small helpers ----------

const run = (cmd, args, opts = {}) =>
  execFileAsync(cmd, args, {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    ...opts,
  }).then(({ stdout }) => stdout.trim());

/** Run a git command, returning null on any failure (no commits, not a repo…). */
async function git(dir, ...args) {
  try {
    return await run("git", ["-C", dir, ...args]);
  } catch {
    return null;
  }
}

/**
 * The directory holding a project's own repo, or null when it has none.
 * A `.git` directory means a normal repo; a `.git` file means a worktree or
 * submodule and points at the real dir. This is deliberately stricter than
 * "git works in here": directories inside a parent repo answer git commands
 * with the *parent's* branch, commits and remote.
 */
async function findGitDir(dir) {
  const gitPath = path.join(dir, ".git");
  const st = await stat(gitPath).catch(() => null);
  if (!st) return null;
  if (st.isDirectory()) return gitPath;
  const linker = await readFile(gitPath, "utf8").catch(() => "");
  const m = linker.match(/^gitdir:\s*(.+)$/m);
  return m ? path.resolve(dir, m[1].trim()) : null;
}

/**
 * The origin URL straight out of `.git/config`, so a routine scan does not
 * spend a whole git spawn on one setting. Returns undefined when the config
 * cannot be read (then the caller falls back to git), null when it is readable
 * but has no origin remote.
 */
async function readRemoteUrl(gitDir) {
  try {
    const lines = (await readFile(path.join(gitDir, "config"), "utf8")).split("\n");
    const start = lines.findIndex((l) => /^\s*\[remote "origin"\]\s*$/.test(l));
    if (start === -1) return null;
    for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
      const url = lines[i].match(/^\s*url\s*=\s*(.+)$/)?.[1].trim();
      if (url) return url;
    }
    return null;
  } catch {
    return undefined;
  }
}

/** First paragraph of a markdown file: prose only, no headings/code fences. */
function firstParagraph(text) {
  const out = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^\s*#{1,6}\s/.test(line)) { if (out.length) break; continue; }
    if (!line.trim()) { if (out.length) break; continue; }
    out.push(line.trim());
    if (out.join(" ").length > DESC_CAP) break;
  }
  return out.join(" ").replace(/\s+/g, " ").replace(/[|`]$/, "").slice(0, DESC_CAP);
}

/**
 * Heading sections with their bullet items (fenced code skipped).
 * Returns at most MAX_HEADINGS_PER_DOC sections that actually have items.
 */
function extractSections(text) {
  const sections = [];
  let cur = null;
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;

    const h = line.match(/^(#{1,3})\s+(.*)/);
    if (h) {
      if (cur && cur.items.length) sections.push(cur);
      const heading = h[2].replace(/[*`_]/g, "").trim();
      cur = { heading: heading.length > 90 ? heading.slice(0, 88).trimEnd() + "…" : heading, items: [] };
      continue;
    }
    const li = line.match(/^\s*[-*+]\s+(?:\[[ xX]\]\s*)?(.*)/);
    if (li && cur && cur.items.length < MAX_ITEMS_PER_HEADING) {
      // Strip markdown emphasis and trailing hard-line-break backslashes.
      const item = li[1].replace(/[*_`]/g, "").replace(/\\+$/, "").trim().slice(0, 140);
      if (item) cur.items.push(item);
    }
  }
  if (cur && cur.items.length) sections.push(cur);
  return sections.slice(0, MAX_HEADINGS_PER_DOC);
}

/** Parse one progress doc into a structured summary. */
function summariseDoc(relName, text, mtime) {
  const done = (text.match(/^\s*[-*+]\s+\[[xX]\]/gm) || []).length;
  const open = (text.match(/^\s*[-*+]\s+\[ \]/gm) || []).length;
  return {
    file: relName,
    updated: mtime,
    description: relName.toLowerCase().includes("readme") ? firstParagraph(text) : "",
    done,
    open,
    sections: extractSections(text),
  };
}

/** Score a candidate doc filename by progress-likelihood (lower = better). */
function docPriority(name) {
  const idx = DOC_PATTERNS.findIndex((re) => re.test(name));
  return idx === -1 ? DOC_PATTERNS.length : idx;
}

// ---------- per-project scan ----------

/**
 * Newest mtime of files under dir (depth ≤ 2, build/vendor dirs pruned).
 *
 * `statDepth` bounds which files are stat'ed: every file is still counted (the
 * "files" fact stays exact), but only those at or above the depth are asked
 * for an mtime. Git repos pass 1 — the commit date already anchors activity,
 * and the top level is where README/STATE work shows up — which skips the
 * bulk of the syscalls in deep trees. Non-git dirs stat everything.
 */
async function newestFile(dir, { statDepth = 2 } = {}) {
  let best = null;
  let files = 0;
  // Repos checked out inside this project. `.git` is pruned from the walk
  // anyway, so the directory entry is free to note here; the walk stops at
  // depth 2, so deeper checkouts stay unseen (nestedRepos says which it saw).
  const nested = [];
  const walk = async (d, depth) => {
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") && depth === 0 && e.isDirectory()) continue;
      if (e.name === ".git" && e.isDirectory()) {
        const rel = path.relative(dir, d);
        if (rel) nested.push(rel);
        continue;
      }
      if (e.isDirectory()) {
        if (depth < 2 && !SKIP_DIRS.has(e.name)) await walk(path.join(d, e.name), depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      files++;
      if (depth > statDepth) continue;
      try {
        const st = await stat(path.join(d, e.name));
        if (!best || st.mtimeMs > best.mtimeMs) best = st;
      } catch {
        // raced with deletion — ignore
      }
    }
  };
  await walk(dir, 0);
  return {
    files,
    newest: best ? best.mtime.toISOString() : null,
    nestedRepos: [...new Set(nested)].sort(),
  };
}

/** Read the project's most progress-like markdown docs (≤ 3). */
async function scanDocs(dir) {
  let names;
  try {
    names = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates = names
    .filter((e) => e.isFile() && /\.md$/i.test(e.name))
    .map((e) => e.name)
    .filter((n) => DOC_PATTERNS.some((re) => re.test(n)))
    .sort((a, b) => docPriority(a) - docPriority(b) || a.localeCompare(b))
    .slice(0, MAX_DOCS_PER_PROJECT);

  const docs = [];
  for (const name of candidates) {
    try {
      const abs = path.join(dir, name);
      const [text, st] = await Promise.all([readFile(abs, "utf8"), stat(abs)]);
      docs.push(summariseDoc(name, text, st.mtime.toISOString().slice(0, 10)));
    } catch {
      // unreadable or vanished — skip
    }
  }

  // README is often pushed out of the top-3 by progress docs, but it is the
  // canonical source of the project's one-line description — read it
  // separately so the description never depends on the doc cap.
  let readmeDescription = "";
  const hasReadme = docs.some((d) => /^readme\.md$/i.test(d.file));
  if (!hasReadme && names.some((e) => e.isFile() && /^readme\.md$/i.test(e.name))) {
    try {
      readmeDescription = firstParagraph(await readFile(path.join(dir, "README.md"), "utf8"));
    } catch {
      // unreadable — leave empty
    }
  }

  return { docs, readmeDescription };
}

/** Scan one project directory into its facts + doc summaries. */
async function scanProject(root, name) {
  const dir = path.join(root, name);
  // Only a `.git` of its own makes this a repo — see findGitDir(). Porcelain v2
  // then gives branch, ahead/behind and changes in a single spawn.
  const gitDir = await findGitDir(dir);
  const statusRaw = gitDir ? await git(dir, "status", "--porcelain=v2", "--branch") : null;
  const hasGit = statusRaw !== null;

  let gitFacts = null;
  let lastCommitSubject = null;
  if (hasGit) {
    // One bounded walk feeds the count, the newest three and the first date.
    // `--max-count` applies before `--reverse` (so `--reverse --max-count=1`
    // returns the *newest* commit), hence taking the last line here; a history
    // longer than the cap falls back to exact walks below.
    const [logRaw, configUrl] = await Promise.all([
      git(dir, "log", `--max-count=${HISTORY_CAP + 1}`, "--format=%ad%x09%s", "--date=short"),
      readRemoteUrl(gitDir),
    ]);
    const remote = configUrl === undefined
      ? await git(dir, "config", "--get", "remote.origin.url")
      : configUrl;

    const statusLines = statusRaw.split("\n").filter(Boolean);
    const headLine = statusLines.find((l) => l.startsWith("# branch.head "));
    const rawBranch = headLine ? headLine.slice("# branch.head ".length).trim() : "";
    const branch = rawBranch && rawBranch !== "(detached)" ? rawBranch : null;
    // Everything that is not a `# ` header is a changed/untracked entry.
    const dirty = statusLines.filter((l) => !l.startsWith("# ")).length;

    const logLines = (logRaw || "").split("\n").filter(Boolean);
    const [lastDate, ...lastRest] = (logLines[0] || "").split("\t");
    lastCommitSubject = lastRest.join("\t") || null;

    let commits = logRaw === null ? null : logLines.length;
    let firstCommitDate = logLines.length ? logLines[logLines.length - 1].split("\t")[0] : null;
    if (logLines.length > HISTORY_CAP) {
      // Too long for the capped walk to prove both values, so ask git directly.
      const [countRaw, firstRaw] = await Promise.all([
        git(dir, "rev-list", "--count", "HEAD"),
        git(dir, "log", "--max-parents=0", "-1", "--format=%ad", "--date=short"),
      ]);
      commits = countRaw ? Number(countRaw) : null;
      firstCommitDate = (firstRaw || "").split("\n")[0] || null;
    }

    gitFacts = {
      branch,
      lastCommitDate: lastDate || null,
      lastCommitSubject,
      dirty,
      commits,
      firstCommitDate,
      remote: remote ? remote.replace(/^git@([^:]+):/, "github.com/").replace(/^https?:\/\//, "").replace(/\.git$/, "") : null,
      recentCommits: logLines.slice(0, 3).map((line) => {
        const [date, ...s] = line.split("\t");
        return { date, subject: s.join("\t") };
      }),
    };
  }

  const fsFacts = await newestFile(dir, hasGit ? { statDepth: 1 } : {});
  const { docs, readmeDescription } = await scanDocs(dir);

  // Activity = the newest signal we have (git or file mtime).
  const activityDate = [gitFacts?.lastCommitDate, fsFacts.newest?.slice(0, 10)]
    .filter(Boolean)
    .sort()
    .pop() || null;

  const readme = docs.find((d) => /readme/i.test(d.file));
  const archiveMarkers = [
    ARCHIVE_NAME_RE.test(name),
    ARCHIVE_COMMIT_RE.test(lastCommitSubject || ""),
    ARCHIVE_TEXT_RE.test((readme?.description || "").slice(0, 200)),
  ].some(Boolean);

  return {
    name,
    kind: hasGit ? "git" : "dir",
    activityDate,
    git: gitFacts,
    files: fsFacts.files,
    nestedRepos: fsFacts.nestedRepos || [],
    newestFile: fsFacts.newest ? fsFacts.newest.slice(0, 10) : null,
    docs,
    description:
      readmeDescription || docs.find((d) => /readme/i.test(d.file))?.description || "",
    archivedMarker: archiveMarkers,
  };
}

// ---------- status derivation ----------

function daysSince(dateStr) {
  if (!dateStr) return null;
  const then = Date.parse(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(then)) return null;
  return Math.max(0, Math.floor((Date.now() - then) / 86400000));
}

function statusOf(project) {
  if (project.archivedMarker) return "archived";
  const d = daysSince(project.activityDate);
  if (d === null) return "dormant";
  if (d <= 3) return "active";
  if (d <= 14) return "recent";
  return "dormant";
}

// ---------- top level ----------

const cache = { at: 0, data: null, pending: null };

/** Bounded-concurrency map. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

async function build() {
  let entries;
  try {
    entries = await readdir(ROOT, { withFileTypes: true });
  } catch (err) {
    throw new Error(`Cannot read projects root ${ROOT}: ${err.message}`);
  }
  const names = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  // `closed/` is a container of retired projects, not a project of its own:
  // scan its children under a `closed/`-prefixed name so each keeps its own
  // git, docs and activity facts.
  const scanNames = [];
  for (const n of names) {
    if (n !== "closed") {
      scanNames.push(n);
      continue;
    }
    const children = await readdir(path.join(ROOT, n), { withFileTypes: true }).catch(() => []);
    for (const c of children) {
      if (c.isDirectory() && !c.name.startsWith(".")) scanNames.push(`${n}/${c.name}`);
    }
  }

  const projects = await pool(scanNames, SCAN_CONCURRENCY, (n) => scanProject(ROOT, n));
  for (const p of projects) {
    p.daysSinceActivity = daysSince(p.activityDate);
    p.status = statusOf(p);
    delete p.archivedMarker;
  }

  // Active first, archived last, then by name.
  const rank = { active: 0, recent: 1, dormant: 2, archived: 3 };
  projects.sort(
    (a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name),
  );

  return {
    generatedAt: new Date().toISOString(),
    root: ROOT,
    export: await exportDiff(projects),
    counts: {
      total: projects.length,
      git: projects.filter((p) => p.kind === "git").length,
      dirs: projects.filter((p) => p.kind === "dir").length,
      active7d: projects.filter((p) => p.daysSinceActivity !== null && p.daysSinceActivity <= 7).length,
      archived: projects.filter((p) => p.status === "archived").length,
      withDocs: projects.filter((p) => p.docs.length > 0).length,
    },
    projects,
  };
}

/**
 * Scan all projects (cached for CACHE_MS; concurrent callers share one scan).
 * `force: true` bypasses the cache.
 */
/**
 * Drop the cached scan, so the next getProjects() rebuilds it. Needed after
 * an export: the payload embeds the export diff, which just became empty.
 */
export function invalidateProjects() {
  cache.data = null;
  cache.at = 0;
}

export async function getProjects({ force = false } = {}) {
  const now = Date.now();
  if (!force && cache.data && now - cache.at < CACHE_MS) return cache.data;
  if (!cache.pending) {
    cache.pending = build()
      .then((data) => {
        cache.data = data;
        cache.at = Date.now();
        return data;
      })
      .finally(() => {
        cache.pending = null;
      });
  }
  return cache.pending;
}

// ---------- export marker (what projects.html last captured) ----------

const EXPORT_MARKER =
  process.env.PROJECTS_EXPORT_MARKER ||
  path.join(path.dirname(new URL(import.meta.url).pathname), "data", "projects-export.json");

/** The few fields worth comparing a later scan against. */
function exportRow(p) {
  return {
    name: p.name,
    files: p.files,
    activityDate: p.activityDate,
    commits: p.kind === "git" ? p.git.commits : null,
    branch: p.kind === "git" ? p.git.branch : null,
    dirty: p.kind === "git" ? p.git.dirty : null,
  };
}

/**
 * Which scanned project a file belongs to: the top-level directory under ROOT
 * that holds it. Null when the file is outside ROOT (nothing to skip).
 */
export function exportHostFor(file) {
  const rel = path.relative(ROOT, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !rel.includes(path.sep)) return null;
  return rel.split(path.sep)[0];
}

/**
 * Record what a projects.html export contained, so the dashboard can say what
 * has moved since. Written by export-projects.js after the page is written.
 *
 * `host` is the project that owns the page file. Writing and committing it
 * moves that project's own files/dirty/commit counts, which is the export
 * happening, not progress — so diffExport leaves it out.
 */
export async function markProjectsExport(projects, file = EXPORT_MARKER, host = null) {
  const marker = {
    exportedAt: new Date().toISOString(),
    host,
    projects: projects.map(exportRow),
  };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(marker, null, 1));
  return marker;
}

/**
 * What moved since `marker` was taken. Pure, so the classification can be
 * tested without a scan; null when the marker is absent — absence is not
 * "nothing changed".
 */
export function diffExport(projects, marker) {
  if (!marker?.exportedAt || !Array.isArray(marker.projects)) return null;

  const host = marker.host ?? null;
  const before = new Map(marker.projects.map((r) => [r.name, r]));
  const added = [];
  const changed = [];
  for (const p of projects) {
    if (p.name === host) continue;
    const prev = before.get(p.name);
    if (!prev) {
      added.push(p.name);
      continue;
    }
    const now = exportRow(p);
    const fields = [];
    if (now.files !== prev.files) fields.push(`files ${prev.files}→${now.files}`);
    if (now.activityDate !== prev.activityDate) fields.push(`activity ${prev.activityDate ?? "—"}→${now.activityDate ?? "—"}`);
    if (now.commits !== prev.commits) fields.push(`commits ${prev.commits}→${now.commits}`);
    if (now.branch !== prev.branch) fields.push(`branch ${prev.branch ?? "—"}→${now.branch ?? "—"}`);
    if (now.dirty !== prev.dirty) fields.push(`uncommitted ${prev.dirty ?? 0}→${now.dirty ?? 0}`);
    if (fields.length) changed.push({ name: p.name, fields });
  }
  const removed = marker.projects.map((r) => r.name).filter((n) => n !== host && !projects.some((p) => p.name === n));
  return { exportedAt: marker.exportedAt, host, added, removed, changed };
}

/**
 * What moved since a daily snapshot row. Pure; null when there is no snapshot
 * to compare against (no snapshot is not "nothing changed").
 *
 * The dashboard's per-project deltas are computed in the browser from the same
 * rows; this is the same comparison in one place, for the exported page.
 */
export function diffSnapshot(projects, snapshot) {
  if (!snapshot?.day || !Array.isArray(snapshot.projects)) return null;

  const before = new Map(snapshot.projects.map((r) => [r.name, r]));
  const added = [];
  const changed = [];
  for (const p of projects) {
    const prev = before.get(p.name);
    if (!prev) {
      added.push(p.name);
      continue;
    }
    const commits = p.kind === "git" ? (p.git?.commits ?? null) : null;
    const done = p.docs.reduce((n, d) => n + (d.done || 0), 0);
    const open = p.docs.reduce((n, d) => n + (d.open || 0), 0);
    const fields = [];
    if (prev.commits != null && commits != null && commits !== prev.commits)
      fields.push(`commits ${prev.commits}→${commits}`);
    if (prev.files !== p.files) fields.push(`files ${prev.files}→${p.files}`);
    if (prev.done !== done) fields.push(`done ${prev.done}→${done}`);
    if (prev.open !== open) fields.push(`open ${prev.open}→${open}`);
    if (prev.status !== p.status) fields.push(`status ${prev.status}→${p.status}`);
    if (fields.length) changed.push({ name: p.name, fields });
  }
  const removed = snapshot.projects.map((r) => r.name).filter((n) => !projects.some((p) => p.name === n));
  return { day: snapshot.day, added, removed, changed };
}

/** Newest snapshot row from the history map, or null when it is empty. */
export function newestSnapshot(history) {
  let newest = null;
  for (const row of history.values()) if (!newest || row.day > newest.day) newest = row;
  return newest;
}

/** Read the newest daily snapshot and compare — null when none exists yet. */
export async function snapshotDiff(projects, file = PROJECTS_HISTORY_FILE) {
  return diffSnapshot(projects, newestSnapshot(await loadProjectsHistory(file)));
}

/** Read the marker and compare — null when no export has run yet. */
export async function exportDiff(projects, file = EXPORT_MARKER) {
  let marker;
  try {
    marker = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
  return diffExport(projects, marker);
}

// ---------- daily snapshot (progress over time) ----------

export const PROJECTS_HISTORY_FILE =
  process.env.SEVEN_DAY_PROJECTS_HISTORY_FILE ||
  path.join(path.dirname(new URL(import.meta.url).pathname), "data", "projects-history.jsonl");

/**
 * Read projects history. Each line is one JSON snapshot:
 *   { day, capturedAt, counts, projects: [compact per-project row] }
 * Returns a Map<day, row>. Missing file → empty map (no snapshots yet).
 */
export async function loadProjectsHistory(file = PROJECTS_HISTORY_FILE) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return new Map();
    throw err;
  }
  const map = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row?.day) map.set(row.day, row);
    } catch {
      // skip a corrupt line rather than losing the whole history
    }
  }
  return map;
}

/**
 * Upsert one projects snapshot for its calendar day. One row per day
 * (write temp file, then rename over — same pattern as freebuff.js).
 */
export async function saveProjectsSnapshot(snapshot, file = PROJECTS_HISTORY_FILE) {
  const history = await loadProjectsHistory(file);
  history.set(snapshot.day, snapshot);

  await mkdir(path.dirname(file), { recursive: true });
  const lines = [...history.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, row]) => JSON.stringify(row));

  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
  await rename(tmp, file);
  return snapshot;
}

/** Compact per-project row — just what trend/delta comparisons need. */
function snapshotRow(p) {
  return {
    name: p.name,
    status: p.status,
    kind: p.kind,
    activityDate: p.activityDate,
    daysSinceActivity: p.daysSinceActivity,
    commits: p.kind === "git" ? (p.git?.commits ?? null) : null,
    dirty: p.kind === "git" ? (p.git?.dirty ?? null) : null,
    files: p.files,
    docs: p.docs.length,
    done: p.docs.reduce((n, d) => n + (d.done || 0), 0),
    open: p.docs.reduce((n, d) => n + (d.open || 0), 0),
  };
}

/**
 * Scan now (bypassing the cache) and persist today's compact row.
 * Called by snapshot.js on its daily run; `day` lets it share the exact
 * calendar-day key with the freebuff snapshot captured in the same run.
 */
export async function captureProjectsSnapshot({ file = PROJECTS_HISTORY_FILE, day } = {}) {
  const data = await getProjects({ force: true });
  const snapshot = {
    day: day || new Date().toLocaleDateString("en-CA"), // local YYYY-MM-DD
    capturedAt: new Date().toISOString(),
    counts: data.counts,
    projects: data.projects.map(snapshotRow),
  };
  await saveProjectsSnapshot(snapshot, file);
  return snapshot;
}
