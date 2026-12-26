/**
 * Database diagnostics for a registered bot.
 *
 * One bot maps to one or more databases: every registered node may carry an
 * encrypted `databaseUrl` credential, and a node without one shares the
 * manager's own connection. The orchestrator resolves those URLs from the
 * registry, detects the provider (Neon vs generic Postgres), reads usage and
 * statistics through the matching source, and closes every connection it
 * opened. Connection strings come from decrypted node credentials or the
 * manager config — never from a Discord option, and none is ever echoed.
 */
import postgres from 'postgres';
import { normalizeDatabaseUrl, sslOptionForUrl } from '../../api/_lib/db-url.js';
import { scanPostgres } from './db-scan.js';
import { fetchNeonUsage, isNeonUrl } from './db-neon.js';
import { buildDatabaseReport, summarizePerformance, summarizeUsage } from './db-report.js';
import { daysElapsedThisMonth } from './db-metrics.js';

export function dbUrlsForBot(bot, { fallbackUrl }) {
  const urls = [];
  const seen = new Set();
  for (const node of bot?.nodes || []) {
    const stored = node?.credentials?.databaseUrl || node?.config?.databaseUrl || fallbackUrl;
    const url = String(stored || '').trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push({
      url,
      nodeIds: [],
      provider: isNeonUrl(url) ? 'neon' : 'postgres',
      stored: node?.credentials?.databaseUrl ? true : false,
      configuredQuota: null,
    });
  }
  // Attach the node ids to each url bucket for reporting.
  return urls.map((entry) => ({
    ...entry,
    nodeIds: (bot?.nodes || [])
      .filter((node) => {
        const stored = node?.credentials?.databaseUrl || node?.config?.databaseUrl || fallbackUrl;
        return String(stored || '').trim() === entry.url;
      })
      .map((node) => node.nodeId),
  }));
}

/**
 * The quota an operator configured for one database, when any.
 * Provider ceilings are usually plan data the provider does not expose; a
 * configured number is an operator estimate, never a provider claim.
 */
export function configuredQuotaFor(url, env) {
  if (isNeonUrl(url)) {
    const value = Number(env.MANAGER_NEON_QUOTA);
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  return null;
}

export function createDbDiagnostics({
  store,
  config,
  env = process.env,
  fetchImpl = fetch,
  openSql = null,
  clock = () => Date.now(),
}) {
  async function databasesForBot(bot) {
    const entries = dbUrlsForBot(bot, { fallbackUrl: config.databaseUrl });
    const results = [];
    for (const entry of entries) {
      const name = entry.stored ? `bot-db:${entry.nodeIds[0] || 'node'}` : 'manager';
      const base = {
        name,
        provider: entry.provider,
        nodes: entry.nodeIds,
        usage: { available: false, reason: null, measured: {}, quota: configuredQuotaFor(entry.url, env) },
        performance: null,
        unavailable: [],
      };

      if (entry.provider === 'neon') {
        const usage = await fetchNeonUsage({ config: neonEnvConfig(env), fetchImpl });
        if (usage.available) {
          const compute = Number(usage.usage.computeTimeSeconds) || 0;
          base.usage = {
            available: true,
            reason: null,
            measured: { computeTimeSeconds: compute, storageBytes: Number(usage.usage.storageBytes) || 0, transferBytes: Number(usage.usage.transferBytes) || 0 },
            perProject: usage.perProject,
            quota: base.usage.quota,
            summary: summarizeUsage({ used: compute, quota: base.usage.quota, daysElapsed: daysElapsedThisMonth() }),
          };
        } else {
          base.usage.reason = usage.reason;
        }
        // Neon hosts expose live stats through SQL too; attempt a native scan so
        // the performance view is not empty when the API key is absent.
        base.performance = await scanPerformance(entry.url, { openSql });
      } else {
        base.performance = await scanPerformance(entry.url, { openSql });
      }
      results.push(base);
    }
    return results;
  }

  return {
    /** `/bot db` health across every database the bot uses. */
    async overview(botId) {
      const bot = await store.getBot(botId);
      if (!bot) return { ok: false, code: 'invalid_bot', message: 'That bot is not registered.' };
      const databases = await databasesForBot(bot);
      return { ok: true, report: buildDatabaseReport({ kind: 'overview', databases }) };
    },

    /** `/bot db stats` — per-database performance statistics. */
    async stats(botId) {
      const bot = await store.getBot(botId);
      if (!bot) return { ok: false, code: 'invalid_bot', message: 'That bot is not registered.' };
      const databases = await databasesForBot(bot);
      return { ok: true, report: buildDatabaseReport({ kind: 'stats', databases }) };
    },

    /** `/bot db usage` — measured monthly usage and (estimated) projection. */
    async usage(botId) {
      const bot = await store.getBot(botId);
      if (!bot) return { ok: false, code: 'invalid_bot', message: 'That bot is not registered.' };
      const databases = await databasesForBot(bot);
      return { ok: true, report: buildDatabaseReport({ kind: 'usage', databases }) };
    },

    /** `/bot db optimize` — non-destructive diagnostics and suggestions. */
    async optimize(botId) {
      const bot = await store.getBot(botId);
      if (!bot) return { ok: false, code: 'invalid_bot', message: 'That bot is not registered.' };
      const databases = await databasesForBot(bot);
      return { ok: true, report: buildDatabaseReport({ kind: 'optimize', databases }) };
    },

    /** `/bot db report` — the full report across every database. */
    async report(botId) {
      const bot = await store.getBot(botId);
      if (!bot) return { ok: false, code: 'invalid_bot', message: 'That bot is not registered.' };
      const databases = await databasesForBot(bot);
      return { ok: true, report: buildDatabaseReport({ kind: 'report', databases }) };
    },
  };
}

function neonEnvConfig(env) {
  return {
    apiKey: String(env.NEON_API_KEY || '').trim() || null,
    projectIds: splitIds(env.NEON_PROJECT_IDS) || (env.NEON_PROJECT_ID ? [String(env.NEON_PROJECT_ID).trim()] : null),
    orgId: String(env.NEON_ORG_ID || '').trim() || null,
  };
}

function splitIds(value) {
  const ids = String(value || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length ? ids : null;
}

async function scanPerformance(databaseUrl, { openSql }) {
  const query = await openQuery(databaseUrl, { openSql });
  if (!query) {
    return emptyPerformance('unable to open a database connection');
  }
  try {
    return summarizePerformance(await scanPostgres({ query }));
  } finally {
    if (query.close) await query.close().catch(() => {});
  }
}

function emptyPerformance(reason) {
  return {
    provider: 'postgres',
    version: null,
    databaseBytes: null,
    connections: { total: 0, byState: {}, idleFraction: null },
    transactions: { committed: 0, rolledBack: 0, deadlocks: 0, conflicts: 0 },
    cacheHitRatio: null,
    topTables: [],
    indexCandidates: [],
    leastUsedIndexes: [],
    duplicateIndexes: [],
    longQueries: [],
    unavailable: [{ key: 'connection', message: reason }],
  };
}

/**
 * Opens the query function used by a scan.
 *
 * A custom `openSql` factory (tests, or an explicit driver override) wins;
 * production uses the postgres driver against the normalised connection string
 * and always closes the pool it opened.
 */
async function openQuery(databaseUrl, { openSql }) {
  if (openSql) return openSql(databaseUrl);
  try {
    const sql = postgres(normalizeDatabaseUrl(databaseUrl), {
      ssl: sslOptionForUrl(databaseUrl),
      max: 2,
      idle_timeout: 20,
      connect_timeout: 10,
    });
    const query = async (text, ...params) => sql.unsafe(text, params);
    query.close = () => sql.end({ timeout: 5 });
    return query;
  } catch {
    return null;
  }
}