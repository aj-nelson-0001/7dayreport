/**
 * One definition of a documented gap.
 *
 * A day the logger knows it missed is a history row with `source:
 * "missed-run"` and no session: it explains the day instead of inventing
 * spend, balance or streak. `--health`, the report the page renders, and
 * anything else that reads history ask this module rather than testing the row
 * shape themselves, so the same row cannot be an explained gap on one view and
 * an unexplained hole on another.
 *
 * A row that claims `missed-run` but carries a session is a real snapshot (the
 * logger's one-row-per-day upsert replaced the gap, or the row is malformed):
 * it counts as recorded and is never reported as a gap.
 */

/** True when this row is a real snapshot (it captured a session), not a note. */
export function isRecorded(snap) {
  return !!snap && !!snap.session;
}

/** True when this history row exists to explain a day rather than record one. */
export function isDocumentedGap(snap) {
  return !!snap && snap.source === "missed-run" && !snap.session;
}

/** The gap's reason when the row is a documented gap, else null. */
export function documentedGapReason(snap) {
  return isDocumentedGap(snap) && typeof snap.reason === "string" ? snap.reason : null;
}

/**
 * Documented gaps whose day is in `days`, oldest first.
 * `history` is the Map loadHistory returns (or a plain array of rows).
 * A day that also has a snapshot is not a gap.
 */
export function documentedGaps(history, days) {
  const wanted = new Set(days);
  const rows = history instanceof Map ? [...history.values()] : history;
  return rows
    .filter((snap) => isDocumentedGap(snap) && wanted.has(snap.day))
    .map((snap) => ({
      day: snap.day,
      reason: typeof snap.reason === "string" ? snap.reason : null,
    }))
    .sort((a, b) => a.day.localeCompare(b.day));
}
