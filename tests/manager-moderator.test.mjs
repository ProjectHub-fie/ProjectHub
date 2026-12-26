/**
 * The moderator-center monitoring surface.
 *
 * `/bot stats`, `/bot ping`, `/bot info`, `/bot logs` and multi-bot `/bot list`
 * are pure reads, but they must still come from verified data: a metric a node
 * did not report is N/A, a docker stat is computed from the raw engine body,
 * and logs only exist where an adapter exposes them. These tests drive the
 * service against a fake telemetry adapter and assert the shapes the embeds
 * render.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { createMemoryStore } = await import('../manager/lib/store-memory.js');
const { createSecretBox } = await import('../manager/lib/crypto.js');
const { createAdapterRegistry } = await import('../manager/lib/adapters/index.js');
const { createManagerService } = await import('../manager/lib/service.js');

const GUILD = '111111111111111111';
const OWNER = '333333333333333333';
const STAFF = '444444444444444444';
const APP = '123456789012345678';

const players = ['primebot', 'orbiter'];

function makeRuntime({ online = true, metrics = {}, latencyMs = 12 } = {}) {
  return {
    metrics,
    latencyMs,
    probe: () =>
      online
        ? { configured: true, ok: true, status: 200, body: { ok: true, applicationId: APP, ...metrics }, elapsedMs: latencyMs }
        : { configured: true, ok: false, error: { name: 'Error', code: 'ECONNREFUSED' }, elapsedMs: null },
  };
}

function makeTelemetryAdapter(runtimes, { id = 'docker-engine', logs = true } = {}) {
  const adapter = {
    id,
    supportsGracefulRestart: false,
    supportsExternalRestart: true,
    supportsExternalStart: true,
    supportsReset: true,
    supportsStats: true,
    supportsLogs: logs,
    describe: () => ({ id }),
    async getStatus(node) {
      return runtimes[node.nodeId]?.online
        ? { state: 'running', running: true, detail: 'container_running' }
        : { state: 'stopped', running: false, detail: 'container_stopped' };
    },
    async getHealth(node) {
      return runtimes[node.nodeId]?.probe() || { configured: false };
    },
    async getStats() {
      return {
        ok: true,
        stats: {
          cpu_stats: { cpu_usage: { total_usage: 200, percpu_usage: [200] }, system_cpu_usage: 1000 },
          precpu_stats: { cpu_usage: { total_usage: 100, percpu_usage: [100] }, system_cpu_usage: 500 },
          memory_stats: { usage: 1048576, limit: 104857600 },
        },
      };
    },
    async getLogs(node) {
      return { ok: true, lines: [`${node.nodeId} line one`, `${node.nodeId} line two`] };
    },
  };
  return adapter;
}

function makeBot(botId, nodeIds) {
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
    nodes: nodeIds.map((nodeId, index) => ({
      botId,
      nodeId,
      adapter: null,
      config: { healthUrl: `https://${nodeId}.test/health`, expectedApplicationId: APP },
      credentials: { signingSecret: `secret-${botId}-${nodeId}` },
      position: index,
    })),
  };
}

async function makeWorld({ settings = {} } = {}) {
  const runtimes = {
    sn1: makeRuntime({ metrics: { gatewayConnected: true, guilds: 3, shards: 1, cpuPercent: 7.5, memoryBytes: 524288 } }),
    sn2: makeRuntime({ metrics: { gatewayConnected: true, guilds: 3, shards: 1 } }),
    ws1: makeRuntime({ metrics: {}, latencyMs: 9 }),
  };
  const adapters = createAdapterRegistry({ adapters: [makeTelemetryAdapter(runtimes)] });
  const store = createMemoryStore({ secretBox: createSecretBox('m'.repeat(64)) });
  await store.upsertBot(makeBot('primebot', ['sn1', 'sn2']));
  await store.upsertBot(makeBot('orbiter', ['ws1']));

  const config = {
    supportGuildId: GUILD,
    ownerIds: [OWNER],
    staffUserIds: [STAFF],
    staffRoleIds: [],
    readonlyUserIds: [],
    readonlyRoleIds: [],
    defaultCooldownSeconds: 0,
    healthTimeoutMs: 500,
    recoveryTimeoutMs: 1000,
    recoveryPollMs: 5,
    confirmationTtlMs: 120000,
    statusConcurrency: 2,
    ...settings,
  };
  const service = createManagerService({ store, adapters, config });
  return { store, service, adapters, runtimes, config };
}

test('/bot stats mixes health-reported and docker-reported metrics without guessing', async () => {
  const { service } = await makeWorld();
  const stats = await service.statsBot('primebot');

  assert.equal(stats.ok, true);
  const sn1 = stats.nodes.find((node) => node.nodeId === 'sn1');
  assert.equal(sn1.isOnline, true);
  assert.equal(sn1.metrics.gatewayConnected, true);
  assert.equal(sn1.metrics.guilds, 3);
  assert.equal(sn1.metrics.shards, 1);
  assert.equal(sn1.metrics.cpuPercent, 7.5, 'health-reported CPU is surfaced');
  assert.equal(sn1.container.cpuPercent, 20, 'docker engine stats are normalised on top');
  assert.equal(sn1.container.memoryBytes, 1048576);

  const sn2 = stats.nodes.find((node) => node.nodeId === 'sn2');
  assert.equal(sn2.container.cpuPercent, 20);
  assert.equal(sn2.metrics.cpuPercent, null, 'a metric a node did not report stays N/A');
  assert.equal(typeof stats.recentOperations, 'object');
});

test('/bot ping returns controller connectivity and latency per node', async () => {
  const { service } = await makeWorld();
  const ping = await service.pingBot('primebot');

  assert.equal(ping.ok, true);
  const sn1 = ping.nodes.find((node) => node.nodeId === 'sn1');
  assert.equal(sn1.controllerConnected, true);
  assert.equal(sn1.latencyMs, 12);
  assert.equal(sn1.gatewayConnected, true);
  assert.equal(sn1.guilds, 3);
  assert.equal(sn1.shards, 1);
  assert.ok(ping.nodes.every((node) => node.checkedAt));
});

test('/bot info reports readiness and recent operations without nodes being assumed', async () => {
  const { service } = await makeWorld();
  const info = await service.infoBot('primebot');

  assert.equal(info.ok, true);
  assert.equal(info.readiness.length, 2);
  const sn1 = info.readiness.find((entry) => entry.nodeId === 'sn1');
  assert.ok(sn1, 'readiness must carry the node id');
  assert.equal(sn1.monitoring, true, 'a node with a health URL is monitored');
  assert.equal(sn1.externalRestartAdapter, true); // bot uses docker-engine
  assert.equal(sn1.nodeId, 'sn1');
  assert.ok(Array.isArray(info.recentOperations));
});

test('/bot logs comes from the adapter when supported and says so when not', async () => {
  const { service } = await makeWorld();
  const logs = await service.getBotLogs('primebot', { limit: 5 });

  assert.equal(logs.ok, true);
  const sn1 = logs.nodes.find((node) => node.nodeId === 'sn1');
  assert.equal(sn1.ok, true);
  assert.deepEqual(sn1.lines, ['sn1 line one', 'sn1 line two']);
});

test('a bot whose adapter exposes no logs reports logs_unsupported honestly', async () => {
  const { store } = await makeWorld();
  const adapters = createAdapterRegistry({
    adapters: [makeTelemetryAdapter({}, { logs: false })],
  });
  const service = createManagerService({
    store,
    adapters,
    config: {
      supportGuildId: GUILD,
      ownerIds: [OWNER],
      staffUserIds: [STAFF],
      staffRoleIds: [],
      defaultCooldownSeconds: 0,
      healthTimeoutMs: 500,
      recoveryTimeoutMs: 1000,
      recoveryPollMs: 5,
      confirmationTtlMs: 120000,
      statusConcurrency: 2,
    },
  });

  const logs = await service.getBotLogs('primebot', { limit: 3 });
  assert.equal(logs.ok, true);
  assert.ok(logs.nodes.every((node) => node.ok === false && node.reason === 'logs_unsupported'));
});

test('/bot list covers every registered bot with a summary', async () => {
  const { service } = await makeWorld();
  const listing = await service.statusAll({ userId: STAFF, guildId: GUILD, roleIds: [] });

  assert.equal(listing.ok, true);
  assert.deepEqual(listing.bots.map((bot) => bot.botId).sort(), [...players].sort());
  assert.match(listing.summary, /online/);
  for (const entry of listing.entries) {
    assert.ok(entry.status.ok);
    assert.equal(entry.status.nodes.length, entry.bot.nodes.length);
  }
});