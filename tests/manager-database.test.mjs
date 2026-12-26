/**
 * Database diagnostics for the moderator center.
 *
 * Everything here is driven with injected fakes — no live Postgres, no Neon
 * account, no production restart. It pins the honest-data rules:
 *   - a quota the provider does not report stays null, never a guessed number;
 *   - SQL counts never masquerade as provider compute credits;
 *   - diagnostics are read-only and namespaced to the manager's own tables;
 *   - embeds never leak a connection string or credential.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { createMemoryStore } = await import('../manager/lib/store-memory.js');
const { createSecretBox } = await import('../manager/lib/crypto.js');
const { createManagerService } = await import('../manager/lib/service.js');
const { createAdapterRegistry } = await import('../manager/lib/adapters/index.js');
const { authorizeCommand, READ_COMMANDS } = await import('../manager/lib/authz.js');
const {
  THRESHOLD_NAMES,
  cacheHitRatio,
  daysElapsedThisMonth,
  duplicateIndexCandidates,
  idleConnectionFraction,
  leastUsedIndexes,
  missingIndexCandidates,
  thresholdLevel,
  usageProjection,
  worstLevel,
} = await import('../manager/lib/db-metrics.js');
const { fetchNeonUsage, isNeonUrl, neonConfig } = await import('../manager/lib/db-neon.js');
const { scanPostgres } = await import('../manager/lib/db-scan.js');
const { buildDatabaseReport, summarizePerformance, summarizeUsage } = await import('../manager/lib/db-report.js');
const { buildDatabaseEmbed } = await import('../manager/lib/embeds.js');
const { configuredQuotaFor, createDbDiagnostics, dbUrlsForBot } = await import('../manager/lib/db-service.js');

const GUILD = '111111111111111111';
const OWNER = '333333333333333333';
const STAFF = '444444444444444444';
const APP = '123456789012345678';

/** A scan that answers the catalog reads with static fixtures. */
function fakeQueryFor(sql) {
  if (sql.includes('pg_stat_database') && !sql.includes('user_tables')) {
    return [{ datname: 'main', numbackends: 5, xact_commit: 1200, xact_rollback: 12, blks_read: 100, blks_hit: 900, deadlocks: 1, conflicts: 0 }];
  }
  if (sql.includes('pg_database_size')) return [{ bytes: 536870912 }];
  if (sql.includes('server_version')) return [{ version: '16.2' }];
  if (sql.includes('pg_stat_user_tables')) {
    return [
      { schemaname: 'public', relname: 'events', seq_scan: 500, idx_scan: 10, n_live_tup: 50000 },
      { schemaname: 'public', relname: 'mail_messages', seq_scan: 40, idx_scan: 2000, n_live_tup: 80000 },
    ];
  }
  if (sql.includes('pg_stat_user_indexes')) {
    return [{ schemaname: 'public', tablename: 'events', indexname: 'events_created_idx', idx_scan: 0 }];
  }
  if (sql.includes("interval '30 seconds'")) {
    return [{ pid: 42, state: 'active', duration: '00:01:00', query: 'SELECT * FROM big_table' }];
  }
  if (sql.includes('pg_stat_activity')) return [{ state: 'active', count: 3 }, { state: 'idle', count: 7 }];
  if (sql.includes('pg_indexes')) return [];
  return [];
}

function fakeQuery(text, ...params) {
  return fakeQueryFor(text);
}

function makeBot(botId, { databaseUrl = 'postgres://user:secret@db.example/primebot' } = {}) {
  return {
    botId,
    botName: botId.charAt(0).toUpperCase() + botId.slice(1),
    discordApplicationId: APP,
    hostingProvider: 'docker',
    managementAdapter: 'docker-engine',
    enabled: true,
    cooldownSeconds: 0,
    authorizedUserIds: [],
    authorizedRoleIds: [],
    nodes: [
      {
        botId,
        nodeId: 'sn1',
        adapter: 'docker-engine',
        config: { containerId: 'abc' },
        credentials: { databaseUrl },
        position: 0,
      },
      {
        botId,
        nodeId: 'sn2',
        adapter: 'docker-engine',
        config: {},
        credentials: {},
        position: 1,
      },
    ],
  };
}

const CONFIG = {
  supportGuildId: GUILD,
  ownerIds: [OWNER],
  staffUserIds: [STAFF],
  staffRoleIds: [],
  readonlyUserIds: [],
  readonlyRoleIds: [],
  databaseUrl: 'postgres://manager:secret@db.example/manager',
  defaultCooldownSeconds: 0,
  healthTimeoutMs: 500,
  recoveryTimeoutMs: 1000,
  recoveryPollMs: 5,
  confirmationTtlMs: 120000,
  statusConcurrency: 2,
};

function makeWorld({ dbEnv = {}, dbFetch = null, bots = [makeBot('primebot')] } = {}) {
  const store = createMemoryStore({ secretBox: createSecretBox('m'.repeat(64)) });
  return (async () => {
    for (const bot of bots) await store.upsertBot(bot);
    const adapters = createAdapterRegistry({ adapters: [] });
    const service = createManagerService({
      store,
      adapters,
      config: CONFIG,
      openSql: async () => {
        const query = fakeQuery;
        query.close = async () => {};
        return query;
      },
      dbEnv,
      dbFetchImpl: dbFetch || (async () => {
        throw new Error('unexpected fetch');
      }),
    });
    return { store, service };
  })();
}

test('thresholdLevel and usageProjection behave honestly with and without a quota', () => {
  assert.equal(thresholdLevel(49), 'ok');
  assert.equal(thresholdLevel(50), 'notice');
  assert.equal(thresholdLevel(70), 'warning');
  assert.equal(thresholdLevel(85), 'critical');
  assert.equal(thresholdLevel(95), 'emergency');
  assert.equal(thresholdLevel(null), 'unknown');
  assert.deepEqual(THRESHOLD_NAMES, { notice: 50, warning: 70, critical: 85, emergency: 95 });

  const withQuota = usageProjection({ used: 5, quota: 10, daysElapsed: 10, days: 30 });
  assert.equal(withQuota.projectedMonth, 15);
  assert.equal(withQuota.dailyRate, 0.5);
  assert.ok(withQuota.exhaustionDate, 'quota-exhaustion date is predicted when a quota exists');

  const withoutQuota = usageProjection({ used: 5, quota: null, daysElapsed: 10, days: 30 });
  assert.equal(withoutQuota.projectedMonth, 15);
  assert.equal(withoutQuota.exhaustionDate, null, 'no exhaustion date without a quota');

  const exhausted = usageProjection({ used: 12, quota: 10, daysElapsed: 10, days: 30 });
  assert.equal(exhausted.exhaustionDate, null, 'an already-exceeded quota reports no future date');
});

test('cache, idle and index heuristics come from real numbers only', () => {
  assert.equal(cacheHitRatio({ blksHit: 900, blksRead: 100 }), 0.9);
  assert.equal(cacheHitRatio({ blksHit: 0, blksRead: 0 }), null);
  assert.equal(idleConnectionFraction({ active: 3, idle: 7 }), 0.7);
  assert.equal(idleConnectionFraction({}), null);
  assert.equal(worstLevel(['ok', 'warning', 'critical']), 'critical');
  assert.equal(worstLevel([]), 'ok');

  const candidates = missingIndexCandidates([
    { schemaname: 'public', relname: 'events', seq_scan: 500, idx_scan: 10, n_live_tup: 50000 },
    { schemaname: 'public', relname: 'users', seq_scan: 5000, idx_scan: 4000, n_live_tup: 200000 },
    { schemaname: 'pg_catalog', relname: 'pg_class', seq_scan: 500, idx_scan: 0, n_live_tup: 500 },
    { schemaname: 'public', relname: 'tiny', seq_scan: 900, idx_scan: 0, n_live_tup: 5 },
  ]);
  assert.deepEqual(candidates.map((row) => row.relname), ['events']);
});

test('scanPostgres normalises native stats and keeps unreadable views separate', async () => {
  const scan = await scanPostgres({ query: fakeQuery });
  assert.equal(scan.provider, 'postgres');
  assert.equal(scan.version, '16.2');
  assert.equal(scan.databaseBytes, 536870912);
  assert.equal(scan.section.stats.xact_commit, 1200);
  assert.equal(scan.section.connections[1].state, 'idle');
  assert.equal(scan.section.topTables.length, 2);
  assert.equal(scan.section.longQueries[0].pid, 42);
  assert.deepEqual(scan.unavailable, []);

  const degraded = await scanPostgres({
    query: async (sql) => {
      if (sql.includes('pg_stat_database')) throw new Error('forbidden');
      return fakeQueryFor(sql);
    },
  });
  assert.equal(degraded.unavailable[0].key, 'database');
  assert.equal(degraded.section.stats.xact_commit, undefined, 'a failed read leaves the section empty, not fabricated');
});

test('fetchNeonUsage reports measured usage and an explicit unavailable state', async () => {
  const okFetch = async (url, init) => ({
    ok: true,
    json: async () => ({
      projects: [
        {
          project_id: 'proj-a',
          consumption_history: [
            { compute_unit_seconds: 3600, PUBLIC_NETWORK_TRANSFER_BYTES: 0, ROOT_BRANCH_BYTES_MONTH: 0 },
            { compute_unit_seconds: 7200, PUBLIC_NETWORK_TRANSFER_BYTES: 0, ROOT_BRANCH_BYTES_MONTH: 0 },
          ],
        },
      ],
      pagination: { cursor: null },
    }),
  });

  const config = { apiKey: 'k', projectIds: null, orgId: null };
  const result = await fetchNeonUsage({ config, fetchImpl: okFetch });
  assert.equal(result.available, true);
  assert.equal(result.usage.computeTimeSeconds, 10800);

  const unconfigured = await fetchNeonUsage({ config: { apiKey: null, projectIds: null, orgId: null } });
  assert.equal(unconfigured.available, false);
  assert.equal(unconfigured.reason, 'neon_api_key_missing');
  assert.deepEqual(unconfigured.usage, {});

  assert.equal(isNeonUrl('postgres://u@ep-1.aws.neon.tech/db'), true);
  assert.equal(isNeonUrl('postgres://u@db.example/db'), false);
  assert.equal(neonConfig({ NEON_PROJECT_IDS: 'a, b', NEON_API_KEY: 'k' }).projectIds.length, 2);
});

test('summarizeUsage keeps measured and estimated figures apart', () => {
  const entry = summarizeUsage({ used: 5, quota: 10, daysElapsed: 10 });
  assert.equal(entry.percent, 50);
  assert.equal(entry.level, 'notice');
  assert.equal(entry.estimated, true);

  const unknown = summarizeUsage({ used: 5, quota: null, daysElapsed: 10 });
  assert.equal(unknown.percent, null);
  assert.equal(unknown.level, 'unknown');
});

test('dbUrlsForBot resolves the encrypted per-node url and the manager fallback', () => {
  const bot = makeBot('primebot');
  const urls = dbUrlsForBot(bot, { fallbackUrl: 'postgres://manager:secret@db.example/manager' });
  assert.equal(urls.length, 2, 'one encrypted url plus the manager fallback for the node without one');
  assert.equal(urls[0].stored, true);
  assert.equal(urls[0].nodeIds[0], 'sn1');
  assert.equal(urls[1].stored, false);
  assert.equal(urls[1].nodeIds[0], 'sn2');
  assert.equal(configuredQuotaFor(urls[0].url, { MANAGER_NEON_QUOTA: '100' }), null, 'a plain postgres url takes no neon quota');
  assert.equal(configuredQuotaFor('postgres://u@ep-1.aws.neon.tech/db', { MANAGER_NEON_QUOTA: '100' }), 100);
});

test('createDbDiagnostics overview/stats/usage/optimize/report resolve from the registry', async () => {
  const store = createMemoryStore({ secretBox: createSecretBox('m'.repeat(64)) });
  await store.upsertBot(makeBot('primebot'));
  const diagnostics = createDbDiagnostics({
    store,
    config: CONFIG,
    env: {},
    openSql: async () => {
      const query = fakeQuery;
      query.close = async () => {};
      return query;
    },
    fetchImpl: async () => {
      throw new Error('unexpected fetch for a non-neon provider');
    },
  });

  const summary = await diagnostics.overview('primebot');
  assert.equal(summary.ok, true);
  const databases = summary.report.databases;
  assert.equal(databases.length, 2);
  assert.equal(databases[0].provider, 'postgres');
  assert.equal(databases[0].performance.databaseBytes, 536870912);
  assert.equal(databases[0].performance.connections.total, 10);
  assert.equal(databases[0].usage.available, false, 'no Neon key, no fabricated usage');

  const report = await diagnostics.report('primebot');
  assert.equal(report.ok, true);
  assert.equal(report.report.kind, 'report');
  assert.equal(report.report.overall.count, 2);

  assert.equal((await diagnostics.stats('nope')).ok, false);
  assert.equal((await diagnostics.optimize('nope')).ok, false);
});

test('service.dbConsole is read-authorized and audits optimize/report', async () => {
  const { store, service } = await makeWorld();

  assert.ok(READ_COMMANDS.includes('db'));
  let auth = authorizeCommand({ command: 'db', guildId: GUILD, userId: '909090909090909090', config: CONFIG, bot: await store.getBot('primebot') });
  assert.equal(auth.allowed, false, 'a stranger has no read grant');
  auth = authorizeCommand({ command: 'db', guildId: GUILD, userId: OWNER, config: CONFIG });
  assert.equal(auth.allowed, true);

  const stats = await service.dbConsole('primebot', 'stats');
  assert.equal(stats.ok, true);
  assert.equal(stats.report.kind, 'stats');

  const before = (await store.listAudit({ botId: 'primebot' })).filter((entry) => String(entry.action).startsWith('db.'));
  const after = await service.dbConsole('primebot', 'report');
  assert.equal(after.ok, true);
  const entries = (await store.listAudit({ botId: 'primebot' })).filter((entry) => String(entry.action).startsWith('db.'));
  assert.equal(entries.length, before.length + 1, 'report is audited');
});

test('the database embed is clean and never leaks a connection string', () => {
  const report = buildDatabaseReport({
    kind: 'usage',
    databases: [
      {
        name: 'bot-db:sn1',
        provider: 'postgres',
        nodes: ['sn1'],
        usage: {
          available: true,
          reason: null,
          measured: { computeTimeSeconds: 3600, storageBytes: 1024, transferBytes: 2048 },
          quota: null,
          summary: summarizeUsage({ used: 3600, quota: null, daysElapsed: daysElapsedThisMonth() }),
        },
        performance: {
          provider: 'postgres',
          version: '16.2',
          databaseBytes: 536870912,
          cacheHitRatio: 0.9,
          connections: { total: 10, idleFraction: 0.7, byState: {} },
          transactions: { committed: 1200, rolledBack: 12, deadlocks: 1, conflicts: 0 },
          unavailable: [],
        },
      },
    ],
  });

  const embed = buildDatabaseEmbed(report);
  const text = JSON.stringify(embed);
  assert.ok(text.includes('Compute: 1.00 h'));
  assert.ok(text.includes('N/A (no quota reported)'));
  assert.ok(!text.includes('postgres://user:secret@'), 'a connection string never reaches the embed');
  assert.ok(!text.includes('secret@'), 'credentials never reach the embed');
  assert.doesNotMatch(text, /undefined|null|NaN/);
});