#!/usr/bin/env node
/**
 * What moved since the newest daily snapshot, read from the exported JSON.
 *
 *   node projects-moved.js                     # public/projects.json
 *   node projects-moved.js /tmp/x/projects.json
 *   PROJECTS_EXPORT_JSON=… node projects-moved.js
 *
 * The sidecar is written by `node export-projects.js`; this only reports it,
 * so terminal/cron output matches what the page said at export time.
 */
import { readFile } from "node:fs/promises";

const file = process.argv[2] || process.env.PROJECTS_EXPORT_JSON || "public/projects.json";

let json;
try {
  json = JSON.parse(await readFile(file, "utf8"));
} catch (err) {
  console.error(`no readable ${file} (${err.code || err.message}) — run node export-projects.js first`);
  process.exit(1);
}

const { projects = [], snapshot, since, host } = json;
const label = host ? `${host} · ` : "";

if (!snapshot?.day) {
  console.log(`${label}${projects.length} projects · no snapshot to compare against`);
  process.exit(0);
}

const changed = snapshot.changed ?? [];
const added = snapshot.added ?? [];
const removed = snapshot.removed ?? [];
const moved = changed.length + added.length + removed.length;

console.log(
  `${label}${projects.length} projects · ${moved} moved since the ${snapshot.day} snapshot` +
    (since?.exportedAt ? ` · last export ${since.exportedAt}` : " · no export baseline"),
);

for (const c of changed) console.log(`  ${c.name}: ${c.fields.join(" · ")}`);
for (const name of added) console.log(`  ${name}: new`);
for (const name of removed) console.log(`  ${name}: gone`);
if (!moved) console.log("  nothing moved");
