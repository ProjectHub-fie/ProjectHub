/**
 * Native PostgreSQL statistics for the moderator center.
 *
 * Every read here uses only documented catalog views:
 * `pg_stat_database`, `pg_stat_user_tables`, `pg_stat_user_indexes`,
 * `pg_stat_activity`, `pg_indexes`/`pg_index` for duplicates, and
 * `pg_database_size`. SQL query counts never equal provider compute credits, so
 * usage projection keeps these two numbers separate.
 *
 * The scanner is driven by an injected `query(sql, ...params)` so tests run
 * against fakes without a live database; the production wiring opens one pooled
 * connection per database and closes it in `finally`.
 */

export function detectProvider(databaseUrl) {
  return /neon\.tech|neonbuild\.io|aws\.neon\.tech/i.test(String(databaseUrl || '')) ? 'neon' : 'postgres';
}

/**
 * Runs the standard stat reads against one database and normalises them.
 *
 * `query` is `(sqlText, ...params) => rows`. A single read failing is recorded
 * in `unavailable` rather than sinking the whole scan, so a database that
 * refuses one catalog view still reports the rest.
 */
export async function scanPostgres({ query, now = new Date() }) {
  const section = { stats: {}, connections: [], topTables: [], longQueries: [], leastUsedIndexes: [], duplicateIndexes: [] };
  const unavailable = [];
  let databaseBytes = null;
  let version = null;

  const reads = [
    [
      'database',
      'SELECT datname, numbackends, xact_commit, xact_rollback, blks_read, blks_hit, tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted, conflicts, deadlocks, checksum_failures FROM pg_stat_database WHERE datname = current_database()',
    ],
    [
      'size',
      'SELECT pg_database_size(current_database()) AS bytes',
    ],
    [
      'version',
      "SELECT current_setting('server_version') AS version",
    ],
    [
      'tables',
      'SELECT schemaname, relname, seq_scan, seq_tup_read, idx_scan, idx_tup_fetch, n_live_tup, n_dead_tup, n_mod_since_analyze, last_analyze, last_vacuum FROM pg_stat_user_tables ORDER BY seq_scan DESC LIMIT 15',
    ],
    [
      'indexes',
      'SELECT schemaname, tablename, indexname, idx_scan FROM pg_stat_user_indexes ORDER BY idx_scan ASC LIMIT 10',
    ],
    [
      'activity',
      "SELECT state, count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() GROUP BY state ORDER BY count DESC",
    ],
    [
      'long',
      "SELECT pid, state, wait_event_type, now() - query_start AS duration, left(query, 120) AS query FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle' AND query_start < now() - interval '30 seconds' ORDER BY query_start ASC LIMIT 10",
    ],
    [
      'duplicates',
      "SELECT t2.tablename, t2.indexname, t2.indkey AS columns FROM (SELECT tablename, indexname, indkey, row_number() OVER (PARTITION BY tablename, indkey ORDER BY indexname) AS rn FROM pg_indexes i JOIN pg_index x ON x.indexrelid = (i.schemaname || '.' || i.indexname)::regclass) t2 WHERE t2.rn > 1 ORDER BY t2.tablename, t2.columns",
    ],
  ];

  for (const [name, sql] of reads) {
    try {
      const rows = await query(sql);
      if (name === 'database') section.stats = rows[0] || {};
      else if (name === 'size') databaseBytes = Number(rows[0]?.bytes) || null;
      else if (name === 'version') version = rows[0]?.version || null;
      else if (name === 'tables') section.topTables = rows || [];
      else if (name === 'indexes') section.leastUsedIndexes = rows || [];
      else if (name === 'activity') section.connections = rows || [];
      else if (name === 'long') section.longQueries = rows || [];
      else if (name === 'duplicates') section.duplicateIndexes = rows || [];
    } catch (error) {
      unavailable.push({ key: name, message: error?.message || 'unreadable' });
    }
  }

  return { provider: 'postgres', version, databaseBytes, section, unavailable };
}