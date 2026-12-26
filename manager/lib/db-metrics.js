/**
 * Pure database-usage math for the moderator center.
 *
 * Nothing here opens a connection and nothing here claims a quota figure a
 * provider did not actually report. Threshold levels, cache-hit ratios, index
 * heuristics and exhaustion projections are computed from the numbers the
 * scanners hand over, so the rules are unit-testable without a live database.
 */

/** Warning thresholds in ascending usage order, with sensible defaults. */
export const THRESHOLDS = [
  { at: 95, level: 'emergency' },
  { at: 85, level: 'critical' },
  { at: 70, level: 'warning' },
  { at: 50, level: 'notice' },
];

/** USAGE_THRESHOLDS string pass-through for callers that read them by name. */
export const THRESHOLD_NAMES = { notice: 50, warning: 70, critical: 85, emergency: 95 };

/**
 * The alert level for a usage percentage.
 *
 * Returns one of `emergency` / `critical` / `warning` / `notice` / `ok`, using
 * the configured defaults. A value below the lowest threshold is `ok`.
 */
export function thresholdLevel(percent, thresholds = THRESHOLDS) {
  if (percent == null || !Number.isFinite(percent)) return 'unknown';
  for (const { at, level } of thresholds) {
    if (percent >= at) return level;
  }
  return 'ok';
}

function daysInCurrentMonth(date = new Date()) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
}

export function daysElapsedThisMonth(now = new Date()) {
  return now.getUTCDate();
}

/**
 * Projects month-end usage and the exhaustion date from a linear daily rate.
 *
 * `quota` may be null when the provider does not expose one — the caller then
 * cannot claim a remaining amount or an exhaustion date, and this returns both
 * as null rather than guessing.
 */
export function usageProjection({ used, quota, daysElapsed, days = daysInCurrentMonth() }) {
  if (used == null || !Number.isFinite(used) || daysElapsed == null || daysElapsed < 1) {
    return { projectedMonth: null, exhaustionDate: null, dailyRate: null };
  }
  const dailyRate = used / daysElapsed;
  const projectedMonth = dailyRate * days;
  if (quota == null || !Number.isFinite(quota) || quota <= used) {
    return { projectedMonth, exhaustionDate: null, dailyRate };
  }
  const remaining = quota - used;
  const daysUntilExhaustion = dailyRate > 0 ? remaining / dailyRate : null;
  const exhaustionDate =
    daysUntilExhaustion == null ? null : new Date(nowPlusDays(daysUntilExhaustion)).toISOString();
  return { projectedMonth, exhaustionDate, dailyRate };
}

function nowPlusDays(days) {
  const base = new Date();
  return base.getTime() + Math.round(days * 24 * 60 * 60 * 1000);
}

/** The share of reads served from the shared buffer, 0..1 (null when unmeasurable). */
export function cacheHitRatio({ blksHit = 0, blksRead = 0 } = {}) {
  const hits = Number(blksHit) || 0;
  const reads = Number(blksRead) || 0;
  const total = hits + reads;
  return total > 0 ? hits / total : null;
}

/** A WAL-friendly label for a measured storage figure. */
export function storageBytesFromRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const value = Number(rows[0]?.bytes ?? rows[0]?.storage_bytes);
  return Number.isFinite(value) ? value : null;
}

/**
 * Candidate tables for an index from `pg_stat_user_tables` rows.
 *
 * The heuristic is deliberately conservative: an index on a table that is never
 * scanned or has almost no rows is noise, catalog tables are excluded, and
 * tables already reading through an index most of the time are skipped. This is
 * a suggestion for a human to verify against a query plan, never an action.
 */
export function missingIndexCandidates(rows, { minSeqScans = 100, minLiveTuples = 1000, indexRatio = 0.05 } = {}) {
  return (rows || [])
    .filter((row) => {
      const relname = row?.relname || row?.table || '';
      if (!relname || relname.startsWith('pg_')) return false;
      if (row?.idx_scan == null) return row.seq_scan >= minSeqScans;
      const seq = Number(row.seq_scan) || 0;
      const idx = Number(row.idx_scan) || 0;
      const live = Number(row.n_live_tup) || 0;
      if (seq < minSeqScans) return false;
      if (live < minLiveTuples) return false;
      const throughIndex = idx / (seq + idx);
      return throughIndex <= indexRatio;
    })
    .sort((a, b) => (Number(b.seq_scan) || 0) - (Number(a.seq_scan) || 0))
    .slice(0, 10);
}

/**
 * The least-used indexes, i.e. candidates for review (never automatic removal).
 */
export function leastUsedIndexes(rows, { minScans = 0, limit = 10 } = {}) {
  return (rows || [])
    .filter((row) => (Number(row.idx_scan) || 0) <= minScans)
    .filter((row) => row?.indexname || row?.index)
    .sort((a, b) => (Number(a.idx_scan) || 0) - (Number(b.idx_scan) || 0))
    .slice(0, limit);
}

/** Duplicate-index candidates for review, from raw `pg_index` rows. */
export function duplicateIndexCandidates(rows) {
  const seen = new Map();
  const duplicates = [];
  for (const row of rows || []) {
    const table = row?.tablename || row?.table || '';
    const key = String(row?.columns || row?.indkey || '');
    if (!table || !key) continue;
    const bucket = `${table}|${key}`;
    if (seen.has(bucket)) {
      duplicates.push({ table, columns: key, indexes: [seen.get(bucket), row?.indexname || row?.index] });
    } else {
      seen.set(bucket, row?.indexname || row?.index || '');
    }
  }
  return duplicates.slice(0, 10);
}

/** Idleness factor from `pg_stat_activity` state counts (connections that are idle). */
export function idleConnectionFraction(stateCounts) {
  const counts = stateCounts || {};
  const total = Object.values(counts).reduce((sum, n) => sum + (Number(n) || 0), 0);
  if (total <= 0) return null;
  const idle = Number(counts.idle || 0) + Number(counts.idle_in_transaction || 0);
  return idle / total;
}

/** The worst (highest) level across several databases, or 'ok' when all are ok. */
export function worstLevel(levels) {
  const order = ['ok', 'notice', 'warning', 'critical', 'emergency'];
  let worstIndex = 0;
  for (const level of levels || []) {
    const index = order.indexOf(level);
    if (index > worstIndex) worstIndex = index;
  }
  return order[worstIndex];
}