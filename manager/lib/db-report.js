/**
 * Pure assembly of the moderator center's database views.
 *
 * These functions turn raw scan rows and usage reads into embed-ready,
 * honestly-labelled summaries. Measured figures are kept apart from estimates:
 * a projection is always marked `estimated`, and a quota that the provider does
 * not expose stays null.
 */
import { cacheHitRatio, daysElapsedThisMonth, duplicateIndexCandidates, idleConnectionFraction, leastUsedIndexes, missingIndexCandidates, thresholdLevel, usageProjection, worstLevel } from './db-metrics.js';

function safe(rows) {
  return Array.isArray(rows) ? rows : [];
}

function stateFraction(connections) {
  const counts = {};
  for (const row of safe(connections)) counts[row.state] = Number(row.count) || 0;
  return counts;
}

/** Standard read for an embed value that must never render null/NaN. */
function metric(value, fallback = 'N/A') {
  if (value == null) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** Summarises one database's performance scan into embed-ready numbers. */
export function summarizePerformance(scan) {
  const stats = scan?.stats || {};
  const connections = stateFraction(scan?.section?.connections);
  const idleness = idleConnectionFraction(connections);
  const topTables = safe(scan?.section?.topTables).map((row) => ({
    table: row.relname || row.table || 'unknown',
    schema: row.schemaname || null,
    seqScans: metric(row.seq_scan, 0),
    idxScans: metric(row.idx_scan, 0),
    liveTuples: Number(row.n_live_tup) || 0,
  }));
  const candidates = missingIndexCandidates(safe(scan?.section?.topTables));
  const leastUsed = leastUsedIndexes(safe(scan?.section?.leastUsedIndexes));
  const duplicates = duplicateIndexCandidates(safe(scan?.section?.duplicateIndexes));
  const longQueries = safe(scan?.section?.longQueries).map((row) => ({
    pid: row.pid,
    state: row.state,
    durationMs: row.duration != null ? Number(row.duration) * 1000 : null,
    query: String(row.query || '').slice(0, 120),
  }));

  return {
    provider: scan?.provider || 'postgres',
    version: scan?.version || null,
    connections: {
      total: Object.values(connections).reduce((sum, n) => sum + n, 0),
      byState: connections,
      idleFraction: idleness,
    },
    transactions: {
      committed: metric(stats.xact_commit, 0),
      rolledBack: metric(stats.xact_rollback, 0),
      deadlocks: metric(stats.deadlocks, 0),
      conflicts: metric(stats.conflicts, 0),
    },
    cacheHitRatio: cacheHitRatio(stats),
    databaseBytes: scan?.databaseBytes ?? null,
    topTables,
    indexCandidates: candidates.map((row) => ({
      table: `${row.schemaname || 'public'}.${row.relname}`,
      seqScans: metric(row.seq_scan, 0),
      idxScans: metric(row.idx_scan, 0),
      liveTuples: metric(row.n_live_tup, 0),
    })),
    leastUsedIndexes: leastUsed.map((row) => ({
      index: `${row.schemaname || 'public'}.${row.indexname || row.index}`,
      table: row.tablename || row.table || 'unknown',
      idxScans: metric(row.idx_scan, 0),
    })),
    duplicateIndexes: duplicates,
    longQueries,
    unavailable: safe(scan?.unavailable),
  };
}

/**
 * Summarises usage for a database.
 *
 * `quota` is the provider's reported ceiling for the month (may be null).
 * `measured` figures come straight from the provider; the projection is always
 * labelled as an estimate. Hidden explicitly: this never derives compute credit
 * from SQL stats.
 */
export function summarizeUsage({ used, quota, daysElapsed = daysElapsedThisMonth() }) {
  const projection = usageProjection({ used, quota, daysElapsed });
  return {
    used,
    quota,
    percent: quota != null && quota > 0 ? (used / quota) * 100 : null,
    level: quota != null && quota > 0 ? thresholdLevel((used / quota) * 100) : 'unknown',
    ...projection,
    estimated: true,
  };
}

/** Combines per-database usage rows into one overall health summary. */
export function summarizeDatabases(databases) {
  const entries = safe(databases).map((entry) => ({
    name: entry.name,
    provider: entry.provider,
    level: entry.usage?.level || entry.performance?.level || 'unknown',
    nodes: entry.nodes,
    bytes: entry.performance?.databaseBytes ?? null,
    cacheHit: entry.performance?.cacheHitRatio ?? null,
  }));

  return {
    count: entries.length,
    entries,
    level: worstLevel(entries.map((entry) => entry.level)),
  };
}

/** A complete, embed-ready report across every database the bot uses. */
export function buildDatabaseReport({ kind, databases }) {
  const overall = summarizeDatabases(databases);
  return {
    kind,
    databases: safe(databases),
    overall,
    generatedAt: new Date().toISOString(),
  };
}