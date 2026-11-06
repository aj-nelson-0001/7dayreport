#!/usr/bin/env node
/**
 * Export the current project list as a standalone HTML page.
 *
 *   node export-projects.js            # writes public/projects.html (+ projects.json)
 *   OUT=/tmp/p.html node export-projects.js
 *   PROJECTS_EXPORT_PAGE=/p.html node export-projects.js   (same knob, longer name)
 *   node export-projects.js --snapshot # only what moved since the newest daily snapshot
 *
 * Reuses the same scanner the dashboard's /api/projects route uses, so the
 * page shows exactly what the dashboard shows: one row per directory under
 * PROJECTS_ROOT, grouped by derived status, each with its README one-liner.
 * Styled with the same black/amber palette as AI_Dashboard/index.html.
 * Zero npm dependencies.
 */

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { exportDiff, exportHostFor, getProjects, markProjectsExport, snapshotDiff } from "./projects.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Where the page goes. Overridable so tests (and OUT) can aim it elsewhere. */
export const PAGE_PATH =
  process.env.PROJECTS_EXPORT_PAGE || process.env.OUT || path.join(__dirname, "public", "projects.html");

/** The project the page lives in — the one whose own churn the diff ignores. */
export const PAGE_HOST = exportHostFor(PAGE_PATH);

/** Machine-readable copy of the page's facts, written beside it. */
export const JSON_PATH =
  process.env.PROJECTS_EXPORT_JSON || path.join(path.dirname(PAGE_PATH), "projects.json");

/** Where `--snapshot` puts its movement-only page. */
export const SNAPSHOT_PAGE =
  process.env.PROJECTS_SINCE_SNAPSHOT_PAGE || path.join(path.dirname(PAGE_PATH), "since-snapshot.html");

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const stamp = (iso) => String(iso).slice(0, 16).replace("T", " ");

const CAP = 5;

/**
 * One "SINCE THE <when> <kind>: …" line, so a printed copy of the page
 * carries its own baselines. Shared by the export and snapshot lines so the
 * two read the same way.
 */
function movementLine(kind, when, moved) {
  const shown = [
    ...moved.changed.map((c) => `${c.name} (${c.fields.join(", ")})`),
    ...moved.added.map((n) => `${n} new`),
  ];
  const gone = moved.removed.length;
  if (!shown.length && !gone) return `<div class="since">SINCE THE ${esc(when)} ${kind}: NOTHING MOVED</div>`;
  const head = shown.slice(0, CAP).join(" · ");
  const more = shown.length > CAP ? ` +${shown.length - CAP} more` : "";
  const goneNote = gone ? ` · ${gone} gone` : "";
  return `<div class="since">SINCE THE ${esc(when)} ${kind}: ${esc(head)}${esc(more)}${esc(goneNote)}</div>`;
}

/** What moved since the previous export. Empty when there was no export yet. */
function sinceNote(since) {
  return since?.exportedAt ? movementLine("EXPORT", stamp(since.exportedAt), since) : "";
}

/** What moved since the newest daily snapshot. Empty when none was captured. */
function snapshotNote(snapshot) {
  return snapshot?.day ? movementLine("SNAPSHOT", snapshot.day, snapshot) : "";
}

const GROUPS = [
  ["active", "Active", "activity within 3 days", "st-active"],
  ["recent", "Recent", "activity within 14 days", "st-recent"],
  ["dormant", "Dormant", "no activity for over 14 days", "st-dormant"],
  ["archived", "Archived", "archived or dated investigation track", "st-archived"],
];

const STATUS_CLASS = { active: "st-active", recent: "st-recent", dormant: "st-dormant", archived: "st-archived" };

/**
 * Every project the snapshot comparison moved, uncapped, as table rows. The
 * summary line caps at CAP to stay one line; a page about movement should not.
 */
function movementSection(data, snapshot) {
  if (!snapshot?.day) {
    return `
    <section class="section">
      <div class="section-head">
        <div>
          <h3>NO SNAPSHOT YET</h3>
          <p>Nothing to compare against — a snapshot row has to be captured first</p>
        </div>
      </div>
    </section>`;
  }

  const rank = new Map(data.projects.map((p) => [p.name, p]));
  const entries = [
    ...snapshot.changed.map((c) => [c.name, c.fields.join(" · ")]),
    ...snapshot.added.map((n) => [n, "new"]),
    ...snapshot.removed.map((n) => [n, "gone"]),
  ];

  if (!entries.length) {
    return `
    <section class="section">
      <div class="section-head">
        <div>
          <h3>NOTHING MOVED</h3>
          <p>since the ${esc(snapshot.day)} snapshot</p>
        </div>
      </div>
    </section>`;
  }

  return `
    <section class="section">
      <div class="section-head">
        <div>
          <h3>WHAT MOVED</h3>
          <p>since the ${esc(snapshot.day)} snapshot</p>
        </div>
        <div class="count">${entries.length} PROJECT${entries.length === 1 ? "" : "S"}</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Project</th><th>What changed</th></tr></thead>
          <tbody>
  ${entries
    .map(([name, change]) => {
      const cls = STATUS_CLASS[rank.get(name)?.status] || "st-archived";
      return `          <tr>
              <td><span class="st ${cls}">${esc(name)}</span></td>
              <td class="change">${esc(change)}</td>
            </tr>`;
    })
    .join("\n")}
          </tbody>
        </table>
      </div>
    </section>`;
}

/**
 * Render the standalone projects page for one scan. Pure: no I/O, so the
 * server can write the same page the CLI writes (POST /api/projects/export).
 * `movementOnly` renders just the snapshot comparison (CLI --snapshot).
 */
export function renderProjectsPage(data, { since = null, snapshot = null, movementOnly = false, generatedAt = new Date() } = {}) {
  // The movement page's own table already enumerates every mover, so its
  // baseline strip states the count instead of repeating a capped summary.
  const moved = snapshot ? snapshot.changed.length + snapshot.added.length + snapshot.removed.length : 0;
  const movementNote = snapshot
    ? `<div class="since">SINCE THE ${esc(snapshot.day)} SNAPSHOT: ${moved} PROJECT${moved === 1 ? "" : "S"} MOVED</div>`
    : `<div class="since">SINCE THE SNAPSHOT: NO SNAPSHOT YET</div>`;
  const baselines = movementOnly
    ? movementNote
    : [sinceNote(since), snapshotNote(snapshot)].filter(Boolean).join("\n  ");
  const groups = GROUPS.map(([key, label, note, cls]) => ({
    key,
    label,
    note,
    cls,
    items: data.projects.filter((p) => p.status === key),
  })).filter((g) => g.items.length);

  const rows = groups
    .map(
      (g) => `
    <section class="section">
      <div class="section-head">
        <div>
          <h3>${esc(g.label)}</h3>
          <p>${esc(g.note)}</p>
        </div>
        <div class="count">${g.items.length} PROJECT${g.items.length === 1 ? "" : "S"}</div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Project</th><th>Description</th><th>Facts</th></tr></thead>
          <tbody>
  ${g.items
    .map((p) => {
      const desc = p.description.replace(/\s+/g, " ").trim();
      const nested = p.nestedRepos || [];
      const meta = [
        p.kind === "git" ? `git · ${esc(p.git?.branch || "no branch")}` : "directory",
        p.activityDate ? `last activity ${esc(p.activityDate)}` : "no activity recorded",
        p.kind === "git" && p.git?.commits != null ? `${p.git.commits} commits` : null,
        p.docs.length ? `${p.docs.length} progress doc${p.docs.length > 1 ? "s" : ""}` : null,
        nested.length
          ? `nested repo${nested.length > 1 ? "s" : ""} ${esc(
              nested.length > 2 ? `${nested.slice(0, 2).join(", ")} +${nested.length - 2}` : nested.join(", "),
            )}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");
      return `          <tr>
              <td><span class="st ${g.cls}">${esc(p.name)}</span></td>
              <td>${desc ? esc(desc) : '<em class="muted">no README description</em>'}</td>
              <td class="facts">${meta}</td>
            </tr>`;
    })
    .join("\n")}
          </tbody>
        </table>
      </div>
    </section>`
    )
    .join("\n");

  const c = data.counts;
  const generated = new Date(generatedAt).toISOString().slice(0, 16).replace("T", " ");
  return `<!doctype html>
  <html lang="en">
  <head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#080807">
  <title>${movementOnly ? `Since ${esc(snapshot?.day ?? "the snapshot")} — movement` : "Projects"} — 7dayreport export</title>
  <style>
  :root {
    color-scheme: dark;
    --bg: #080807; --panel: #11110e; --panel2: #17150f; --line: #332714;
    --yellow: #ffd447; --orange: #ff922e; --cream: #fff4cc; --muted: #a89d80;
    --green: #a8d987; --red: #ff765e; --radius: 18px; --shadow: 0 18px 60px #0007;
  }
  * { box-sizing: border-box; }
  html { background: var(--bg); }
  body {
    margin: 0; color: var(--cream);
    background:
      radial-gradient(ellipse at 90% -10%, #5b371a45, transparent 34rem),
      radial-gradient(ellipse at -10% 20%, #6b5a1628, transparent 32rem),
      var(--bg);
    font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont,
          "Segoe UI", sans-serif;
    min-height: 100vh;
  }
  .wrap { max-width: 1100px; margin: auto; padding: 38px 26px 72px; }
  .top { display: flex; align-items: center; justify-content: space-between;
         gap: 20px; margin-bottom: 34px; }
  .brand { display: flex; align-items: center; gap: 14px; }
  .mark { width: 42px; height: 42px; border-radius: 13px; display: grid;
          place-items: center; color: #171107; font-weight: 1000;
          background: linear-gradient(145deg, var(--yellow), var(--orange));
          box-shadow: 0 6px 26px #ffb3223d; }
  .brand h1 { font-size: 16px; letter-spacing: .04em; margin: 0; color: var(--cream); }
  .brand p { font-size: 12px; color: var(--muted); margin: 2px 0 0; }
  .updated { font-size: 12px; color: var(--muted); text-align: right; }
  .updated strong { color: var(--yellow); font-weight: 650; }
  .summary { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 26px; }
  .since { font-size: 12px; letter-spacing: .06em; color: var(--muted);
           margin: -14px 0 26px; }
  .tag { display: inline-flex; align-items: center; gap: 7px; padding: 7px 10px;
         border: 1px solid #56421d; border-radius: 100px; background: #211b0d;
         color: var(--yellow); font-size: 11px; font-weight: 750;
         letter-spacing: .05em; width: max-content; }
  .tag:before { content: ""; width: 6px; height: 6px; border-radius: 50%;
                background: var(--yellow); box-shadow: 0 0 10px var(--yellow); }
  .section { margin-top: 28px; }
  .section-head { display: flex; justify-content: space-between; align-items: end;
                  gap: 16px; margin-bottom: 14px; }
  .section-head h3 { font-size: 21px; color: var(--yellow); margin: 0;
                     letter-spacing: -.025em; }
  .section-head p { font-size: 12px; color: var(--muted); margin: 3px 0 0; }
  .count { font-size: 11px; color: var(--orange); border: 1px solid #4b3118;
           background: #1d140d; padding: 6px 10px; border-radius: 999px;
           white-space: nowrap; }
  .table-wrap { overflow: auto; border: 1px solid var(--line); background: #0e0e0c;
                border-radius: var(--radius); box-shadow: var(--shadow); }
  table { width: 100%; border-collapse: collapse; min-width: 690px; }
  th { text-align: left; text-transform: uppercase; letter-spacing: .1em;
       font-size: 10px; color: #a99b76; padding: 14px 18px;
       border-bottom: 1px solid var(--line); background: #14120e; }
  td { padding: 13px 18px; border-bottom: 1px solid #262117; font-size: 13px;
       vertical-align: top; }
  tbody tr:last-child td { border-bottom: 0; }
  tbody tr:hover { background: #19160f; }
  .st { display: inline-block; padding: 4px 9px; border-radius: 999px;
         font-family: ui-monospace, monospace; font-size: 12px; font-weight: 700;
         white-space: nowrap; }
  .st-active   { background: #1c2815; color: var(--green); }
  .st-recent   { background: #211b0d; color: var(--yellow); }
  .st-dormant  { background: #2a1d0e; color: var(--orange); }
  .st-archived { background: #1b1a16; color: var(--muted); }
  .facts { color: var(--muted); font-size: 11px; white-space: nowrap;
           text-align: right; }
  .change { color: var(--cream); font-size: 12px; }
  .muted { color: var(--muted); }
  .footer { border-top: 1px solid #282217; margin-top: 38px; padding-top: 17px;
            display: flex; justify-content: space-between; gap: 12px;
            color: #837a66; font-size: 11px; }
  .footer code { color: #d8c9a5; }
  @media (max-width: 640px) {
    .wrap { padding: 22px 14px 48px; }
    .top { align-items: flex-start; }
    .facts { white-space: normal; text-align: left; }
  }
  </style>
  </head>
  <body>
  <div class="wrap">
    <header class="top">
      <div class="brand">
        <div class="mark">P</div>
        <div>
          <h1>${movementOnly ? "WHAT MOVED / ~/Projects" : "PROJECTS / ~/Projects"}</h1>
          <p>${movementOnly ? `7dayreport export · since the ${esc(snapshot?.day ?? "newest")} snapshot` : "7dayreport export · same scanner as the dashboard's projects panel"}</p>
        </div>
      </div>
      <div class="updated">GENERATED<br><strong>${esc(generated)}</strong></div>
    </header>

    <div class="summary">
      <span class="tag">${c.total} PROJECTS</span>
      <span class="tag">${c.active7d} ACTIVE THIS WEEK</span>
      <span class="tag">${c.withDocs} WITH PROGRESS DOCS</span>
      <span class="tag">${c.git} GIT REPOS</span>
      <span class="tag">${c.archived} ARCHIVED</span>
    </div>
  ${baselines}
  ${movementOnly ? movementSection(data, snapshot) : rows}
    <footer class="footer">
      <span>Black / amber edition · matches AI_Dashboard palette</span>
      <span>One HTML file, no external assets — opens straight from disk</span>
      <span>Regenerate with <code>node export-projects.js${movementOnly ? " --snapshot" : ""}</code></span>
    </footer>
  </div>
  </body>
  </html>
`;
}

/**
 * The page's facts as JSON, for tools that should not parse HTML. Same
 * baselines and projects as the page, written in the same export step.
 */
export function projectsJson(data, { since = null, snapshot = null, generatedAt = new Date() } = {}) {
  return (
    JSON.stringify(
      {
        generatedAt: new Date(generatedAt).toISOString(),
        host: PAGE_HOST,
        counts: data.counts,
        since,
        snapshot,
        projects: data.projects,
      },
      null,
      2,
    ) + "\n"
  );
}

const CLOCK = /GENERATED<br><strong>[^<]*<\/strong>/;
const EXPORT_LINE = /<div class="since">SINCE THE [^<]*?EXPORT:[^<]*<\/div>/;

/**
 * Two pages that say the same thing: equal once the GENERATED clock — and,
 * unless `withSince` is asked for, the "since export" line — is ignored. The
 * baseline line only records which export preceded a write, so on its own it
 * is not worth dirtying a tracked file for.
 */
export function samePage(a, b, { withSince = true } = {}) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const norm = (html) => (withSince ? html : html.replace(EXPORT_LINE, "")).replace(CLOCK, "");
  return norm(a) === norm(b);
}

/**
 * Render and write the page, then mark it as the baseline — unless what it
 * would say is already on disk. Shared by the CLI and POST /api/projects/export
 * so both paths behave identically, including the no-op case.
 *
 * A skipped export leaves the marker alone: the page keeps its timestamp and
 * the next "since export" still refers to the last real write.
 */
export async function exportProjectsPage(data) {
  // Both baselines are taken before the marker moves.
  const since = await exportDiff(data.projects);
  const snapshot = await snapshotDiff(data.projects);
  const existing = await readFile(PAGE_PATH, "utf8").catch(() => null);

  const generatedAt = new Date();
  const html = renderProjectsPage(data, { since, snapshot, generatedAt });
  const result = (wrote, host, exportedAt, bytes = existing, marked = true, json = null) => ({
    wrote,
    marked,
    json,
    bytes: Buffer.byteLength(bytes, "utf8"),
    projects: data.projects.length,
    host,
    exportedAt,
  });

  // Nothing to report since the last export. The baseline must not move — that
  // would make "since export" trail one export behind forever — so only a real
  // content change (a new snapshot line, or a page from an older build) is
  // written, and the marker stays where it is.
  const quiet = !!since && !since.added.length && !since.changed.length && !since.removed.length;
  if (existing && quiet) {
    if (samePage(existing, html, { withSince: false })) return result(false, PAGE_HOST, since.exportedAt);
    await writeFile(PAGE_PATH, html, "utf8");
    await writeFile(JSON_PATH, projectsJson(data, { since, snapshot, generatedAt }), "utf8");
    return result(true, PAGE_HOST, since.exportedAt, html, false, JSON_PATH);
  }

  if (samePage(existing, html)) return result(false, PAGE_HOST, since?.exportedAt ?? null, existing, false);

  await writeFile(PAGE_PATH, html, "utf8");
  await writeFile(JSON_PATH, projectsJson(data, { since, snapshot, generatedAt }), "utf8");
  // Remember what this page captured, so the dashboard can list what moved since.
  const marker = await markProjectsExport(data.projects, undefined, PAGE_HOST);
  return result(true, marker.host, marker.exportedAt, html, true, JSON_PATH);
}

/**
 * Render and write `--snapshot`: only what moved since the newest daily
 * snapshot. A view, not a baseline — it never touches the marker.
 */
export async function exportSnapshotPage(data, { page = SNAPSHOT_PAGE, history } = {}) {
  const snapshot = await snapshotDiff(data.projects, history);
  const html = renderProjectsPage(data, { snapshot, movementOnly: true });
  await writeFile(page, html, "utf8");
  return { wrote: page, bytes: Buffer.byteLength(html, "utf8"), projects: data.projects.length, day: snapshot?.day ?? null };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const data = await getProjects({ force: true });

  if (process.argv.includes("--snapshot")) {
    const view = await exportSnapshotPage(data);
    console.log(
      view.day
        ? `wrote ${view.wrote} (${view.bytes} bytes, ${view.projects} projects; moved since the ${view.day} snapshot)`
        : `wrote ${view.wrote} (${view.bytes} bytes, ${view.projects} projects; no snapshot to compare against)`,
    );
    process.exit(0);
  }

  const result = await exportProjectsPage(data);
  const where = process.env.PROJECTS_EXPORT_MARKER || "data/projects-export.json";

  if (!result.wrote) {
    console.log(
      `${PAGE_PATH} already says everything (${result.bytes} bytes, ${result.projects} projects) — not rewritten; baseline stays at ${result.exportedAt ?? "none"}`,
    );
  } else if (!result.marked) {
    console.log(`rewrote ${PAGE_PATH} (${result.bytes} bytes, ${result.projects} projects); nothing moved, baseline stays at ${result.exportedAt}`);
  } else {
    console.log(`wrote ${PAGE_PATH} (${result.bytes} bytes, ${result.projects} projects)`);
    console.log(`marked export at ${result.exportedAt} (${where}${PAGE_HOST ? `, ${PAGE_HOST} skipped` : ""})`);
  }
  if (result.json) console.log(`wrote ${result.json} (same facts, JSON)`);
}
