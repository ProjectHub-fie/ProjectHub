/**
 * The restart algorithm end to end, against the real controller, the real
 * service, the real memory store and the real WispByte adapter.
 *
 * Time is injected: the fake clock's `sleep` advances it, so a recovery timeout
 * is exercised in milliseconds rather than minutes. No test touches the
 * network, a Discord gateway or a managed bot's process.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { createMemoryStore, DuplicateOperationError } = await import('../manager/lib/store-memory.js');
const { createSecretBox } = await import('../manager/lib/crypto.js');
const { restartNode, restartAllNodes, startNode, resetNode } = await import('../manager/lib/controller.js');
const { createAdapterRegistry } = await import('../manager/lib/adapters/index.js');
const { createManagerService } = await import('../manager/lib/service.js');

const GUILD = '111111111111111111';
const OWNER = '333333333333333333';
const STAFF = '444444444444444444';
const MODERATOR = '555555555555555555';
const STRANGER = '666666666666666666';
const APP = '123456789012345678';

function makeClock(start = 1_800_000_000_000) {
  let value = start;
  return {
    now: () => value,
    advance: (ms) => {
      value += ms;
    },
    sleep: async (ms) => {
      value += Math.max(0, Number(ms) || 0);
    },
  };
}

function makeRuntime({ online = true, applicationId = APP, container = null } = {}) {
  const runtime = { online, applicationId, container, probesUntilOnline: null };
  runtime.probe = () => {
    if (!runtime.online && runtime.probesUntilOnline != null) {
      if (runtime.probesUntilOnline-- <= 0) runtime.online = true;
    }
    return runtime.online
      ? { configured: true, ok: true, status: 200, body: { ok: true, applicationId: runtime.applicationId } }
      : { configured: true, ok: false, status: null, body: null, error: { name: 'Error', code: 'ECONNREFUSED' } };
  };
  runtime.goDown = (probesUntilOnline = 0) => {
    runtime.online = false;
    runtime.probesUntilOnline = probesUntilOnline;
    if (runtime.container) runtime.container = { State: { Running: true, Status: 'running' } };
  };
  return runtime;
}

function makeAdapter(runtimes, { id = 'http-graceful', graceful = true, external = false, restartResult = null, onRestart = null } = {}) {
  const adapter = {
    id,
    supportsGracefulRestart: graceful,
    supportsExternalRestart: external,
    capabilityReason: external || graceful ? null : 'test_monitor_only',
    calls: [],
    describe() {
      return { id, note: 'test adapter' };
    },
    async getStatus(node) {
      return runtimes[node.nodeId]?.container || { state: 'unknown', detail: 'no_container_api' };
    },
    async getHealth(node) {
      return runtimes[node.nodeId]?.probe() || { configured: false };
    },
    async restart(node, context) {
      adapter.calls.push({ nodeId: node.nodeId, mode: context.mode, operationId: context.operationId });
      if (onRestart) return onRestart(node, context, adapter);
      if (restartResult) return restartResult;
      return { ok: true, mode: context.mode };
    },
  };
  return adapter;
}

function makeBot(nodeIds, { adapter = 'http-graceful', expected = APP, cooldownSeconds = 0, authorizedUserIds = [MODERATOR] } = {}) {
  return {
    botId: 'primebot',
    botName: 'PrimeBot',
    discordApplicationId: APP,
    hostingProvider: 'docker',
    managementAdapter: adapter,
    enabled: true,
    cooldownSeconds,
    authorizedUserIds,
    authorizedRoleIds: [],
    nodes: nodeIds.map((nodeId, index) => ({
      botId: 'primebot',
      nodeId,
      adapter: null,
      config: { healthUrl: `https://${nodeId}.test/health`, expectedApplicationId: expected },
      credentials: { signingSecret: `secret-${nodeId}` },
      position: index,
    })),
  };
}

async function seed({ nodeIds = ['sn1'], adapter = 'http-graceful', cooldownSeconds = 0, runtimes = null } = {}) {
  const clock = makeClock();
  const secretBox = createSecretBox('t'.repeat(64));
  const store = createMemoryStore({ secretBox, clock: () => new Date(clock.now()) });
  const runtimeMap = runtimes || Object.fromEntries(nodeIds.map((nodeId) => [nodeId, makeRuntime()]));
  await store.upsertBot(makeBot(nodeIds, { adapter, cooldownSeconds }));

  const config = {
    supportGuildId: GUILD,
    ownerIds: [OWNER],
    staffUserIds: [STAFF],
    staffRoleIds: [],
    defaultCooldownSeconds: 0,
    healthTimeoutMs: 1000,
    recoveryTimeoutMs: 20000,
    recoveryPollMs: 5000,
    confirmationTtlMs: 120000,
    statusConcurrency: 2,
  };

  return {
    clock,
    store,
    runtimes: runtimeMap,
    config,
    actor: { userId: STAFF, tag: 'staff#0001', guildId: GUILD, roleIds: [] },
    moderator: { userId: MODERATOR, tag: 'mod#0001', guildId: GUILD, roleIds: [] },
    stranger: { userId: STRANGER, tag: 'stranger#0001', guildId: GUILD, roleIds: [] },
  };
}

function params(world, adapters, overrides = {}) {
  return {
    store: world.store,
    adapters,
    config: world.config,
    bot: world.bot || null,
    actor: world.actor,
    now: world.clock.now,
    sleep: world.clock.sleep,
    ...overrides,
  };
}

async function loadBot(world) {
  world.bot = await world.store.getBot('primebot');
  return world.bot;
}

test('an online node is restarted gracefully and verified by identity', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes, {
    onRestart: (node) => {
      world.runtimes[node.nodeId].goDown(1);
      return { ok: true, mode: 'graceful' };
    },
  });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, true);
  assert.equal(result.code, 'restarted');
  assert.equal(result.mechanism, 'graceful');
  assert.equal(result.identityVerified, true);
  assert.equal(result.attempts, 2);
  assert.equal(adapter.calls.length, 1);
  assert.equal(adapter.calls[0].mode, 'graceful');

  const [operation] = await world.store.listOperations({ botId: 'primebot' });
  assert.equal(operation.state, 'succeeded');
  assert.equal(operation.mechanism, 'graceful');

  const [audit] = await world.store.listAudit({ botId: 'primebot' });
  assert.equal(audit.action, 'restart');
  assert.equal(audit.outcome, 'succeeded');
  assert.equal(audit.actorId, STAFF);
  assert.equal(audit.nodeId, 'sn1');
});

test('graceful is preferred and external is not used while the process answers', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes, { graceful: true, external: true });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, true);
  assert.equal(result.mechanism, 'graceful');
  assert.deepEqual(adapter.calls.map((call) => call.mode), ['graceful']);
});

test('a completely stopped node is started through an external adapter, never over HTTP', async () => {
  const world = await seed({
    adapter: 'docker-engine',
    runtimes: { sn1: makeRuntime({ online: false, container: { State: { Running: false, Status: 'exited' } } }) },
  });
  const adapter = makeAdapter(world.runtimes, {
    id: 'docker-engine',
    graceful: false,
    external: true,
    onRestart: (node) => {
      world.runtimes[node.nodeId].online = true;
      world.runtimes[node.nodeId].probesUntilOnline = 0;
      world.runtimes[node.nodeId].container = { State: { Running: true, Status: 'running' } };
      return { ok: true, mode: 'external' };
    },
  });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, true);
  assert.equal(result.mechanism, 'external');
  assert.deepEqual(adapter.calls.map((call) => call.mode), ['external']);
});

test('a stopped node with no external capability reports that honestly and sends nothing', async () => {
  const world = await seed({ runtimes: { sn1: makeRuntime({ online: false }) } });
  const adapter = makeAdapter(world.runtimes, { graceful: true, external: false });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'external_restart_unavailable');
  assert.equal(result.capabilityUnavailable, true);
  assert.match(result.message, /can only restart a reachable process/);
  assert.equal(adapter.calls.length, 0, 'a stopped process must never receive an HTTP restart');

  const [operation] = await world.store.listOperations({ botId: 'primebot' });
  assert.equal(operation.state, 'failed');
  assert.equal(operation.code, 'external_restart_unavailable');
});

test('the real WispByte adapter refuses external restart and says why', async () => {
  const world = await seed({ nodeIds: ['sn1'], adapter: 'wispbyte' });
  const adapters = createAdapterRegistry();
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, applicationId: APP }) });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1', fetchImpl }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'external_restart_unavailable');
  assert.match(result.message, /wispbyte/i);
  assert.match(result.reason, /wispbyte_no_supported_restart_api/);

  const capability = adapters.capabilityMatrix().find((entry) => entry.id === 'wispbyte');
  assert.equal(capability.external, false);
  assert.equal(capability.graceful, false);
});

test('a refused graceful request is a failed restart, not a success', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes, { restartResult: { ok: false, reason: 'management_endpoint_rejected' } });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'restart_failed');
  assert.match(result.message, /management_endpoint_rejected/);

  const [audit] = await world.store.listAudit({ botId: 'primebot' });
  assert.equal(audit.outcome, 'failed');
});

test('a node that never recovers ends in recovery_timeout, not success', async () => {
  const world = await seed({
    adapter: 'docker-engine',
    runtimes: { sn1: makeRuntime({ online: false, container: { State: { Running: true, Status: 'running' } } }) },
  });
  const adapter = makeAdapter(world.runtimes, { id: 'docker-engine', graceful: false, external: true });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'recovery_timeout');
  assert.equal(result.mechanism, 'external');
  assert.equal(result.state, 'degraded');
  assert.equal(result.failureLayer, 'process');
  assert.equal(result.attempts, 4);

  const [operation] = await world.store.listOperations({ botId: 'primebot' });
  assert.equal(operation.state, 'failed');
  assert.equal(operation.code, 'recovery_timeout');
});

test('the wrong bot coming back is an identity failure', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes, {
    onRestart: (node) => {
      world.runtimes[node.nodeId].applicationId = '999999999999999999';
      world.runtimes[node.nodeId].online = true;
      return { ok: true, mode: 'graceful' };
    },
  });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'identity_mismatch');
  assert.equal(result.failureLayer, 'identity');
});

test('an unauthorized moderator cannot restart and the denial is audited', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1', actor: world.stranger }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'not_authorized');
  assert.equal(adapter.calls.length, 0);
  assert.deepEqual(await world.store.listOperations({ botId: 'primebot' }), []);

  const [audit] = await world.store.listAudit({ botId: 'primebot' });
  assert.equal(audit.outcome, 'denied');
  assert.equal(audit.code, 'not_authorized');
});

test('a per-bot moderator is authorized for that bot', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1', actor: world.moderator }));
  assert.equal(result.ok, true);
});

test('a duplicate restart is rejected while an operation is active', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });
  await world.store.createOperations([
    { botId: 'primebot', nodeId: 'sn1', scope: 'node', action: 'restart', state: 'running', requestedBy: STAFF },
  ]);

  const result = await restartNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'operation_in_progress');
  assert.equal(adapter.calls.length, 0);
});

test('the cooldown blocks an immediate second restart and expires with time', async () => {
  const world = await seed({ cooldownSeconds: 60 });
  const adapter = makeAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });
  const bot = await loadBot(world);

  const [previous] = await world.store.createOperations([
    { botId: 'primebot', nodeId: 'sn1', scope: 'node', action: 'restart', state: 'pending', requestedBy: STAFF },
  ]);
  await world.store.completeOperation(previous.id, { state: 'succeeded', code: 'restarted' });

  const blocked = await restartNode(params(world, adapters, { bot, nodeId: 'sn1' }));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'cooldown');
  assert.ok(blocked.retryAfterMs > 0);

  world.clock.advance(61_000);
  const allowed = await restartNode(params(world, adapters, { bot, nodeId: 'sn1' }));
  assert.equal(allowed.ok, true);
});

test('restart-all is sequential, waits for each recovery and keeps the other shards up', async () => {
  const world = await seed({ nodeIds: ['sn1', 'sn2', 'sn3'] });
  const order = [];
  const adapter = makeAdapter(world.runtimes, {
    onRestart: (node) => {
      for (const prior of order) {
        assert.equal(world.runtimes[prior].online, true, `${prior} must be back before ${node.nodeId} is restarted`);
      }
      order.push(node.nodeId);
      world.runtimes[node.nodeId].goDown(1);
      return { ok: true, mode: 'graceful' };
    },
  });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartAllNodes(params(world, adapters, { bot: await loadBot(world) }));

  assert.equal(result.ok, true);
  assert.deepEqual(order, ['sn1', 'sn2', 'sn3']);
  assert.deepEqual(result.nodeResults.map((entry) => entry.nodeId), ['sn1', 'sn2', 'sn3']);
  assert.equal(adapter.calls.length, 3);

  const operations = await world.store.listOperations({ botId: 'primebot' });
  const parent = operations.find((operation) => operation.scope === 'all');
  assert.equal(parent.state, 'succeeded');
  assert.equal(parent.action, 'restart-all');
  assert.equal(operations.filter((operation) => operation.scope === 'child' && operation.state === 'succeeded').length, 3);

  const audit = await world.store.listAudit({ botId: 'primebot' });
  assert.ok(audit.some((entry) => entry.action === 'restart-all' && entry.outcome === 'succeeded'));
});

test('restart-all stops at the first failure instead of taking every node down', async () => {
  const world = await seed({ nodeIds: ['sn1', 'sn2', 'sn3'] });
  const adapter = makeAdapter(world.runtimes, {
    graceful: false,
    external: true,
    onRestart: (node) => {
      if (node.nodeId === 'sn2') return { ok: false, reason: 'container_api_rejected' };
      return { ok: true, mode: 'external' };
    },
  });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await restartAllNodes(params(world, adapters, { bot: await loadBot(world) }));

  assert.equal(result.ok, false);
  assert.equal(result.nodeResults.length, 2);
  assert.equal(result.nodeResults[1].nodeId, 'sn2');
  assert.deepEqual(adapter.calls.map((call) => call.nodeId), ['sn1', 'sn2'], 'sn3 must not be touched');

  const operations = await world.store.listOperations({ botId: 'primebot' });
  const parent = operations.find((operation) => operation.scope === 'all');
  assert.equal(parent.state, 'failed');
  assert.equal(parent.code, 'restart_all_stopped');
  const children = operations.filter((operation) => operation.scope === 'child');
  assert.equal(children.length, 3, 'every child was recorded, even the one never attempted');
  const skipped = children.find((operation) => operation.nodeId === 'sn3');
  assert.equal(skipped.state, 'failed');
  assert.equal(skipped.code, 'not_attempted');
});

test('the manager keeps answering while every managed node is stopped', async () => {
  const world = await seed({
    nodeIds: ['sn1', 'sn2', 'sn3'],
    runtimes: Object.fromEntries(['sn1', 'sn2', 'sn3'].map((nodeId) => [nodeId, makeRuntime({ online: false })])),
  });
  const adapter = makeAdapter(world.runtimes, { graceful: true, external: false });
  const adapters = createAdapterRegistry({ adapters: [adapter] });
  const service = createManagerService({ store: world.store, adapters, config: world.config, clock: world.clock.now, sleep: world.clock.sleep });

  const statuses = await service.statusAll(world.actor);
  assert.equal(statuses.ok, true);
  assert.equal(statuses.entries.length, 1);
  assert.deepEqual(statuses.entries[0].status.nodes.map((node) => node.state), ['stopped', 'stopped', 'stopped']);

  const preview = await service.beginRestart({ botId: 'primebot', nodeId: 'sn1', actor: world.actor });
  assert.equal(preview.ok, true, 'the confirmation can still be offered');

  const result = await service.confirmRestart({ jti: preview.confirmation.jti, actor: world.actor });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'external_restart_unavailable');

  // The store is still healthy and the manager still lists the bot.
  assert.equal((await service.listBots()).length, 1);
});

test('status records the last successful check and a growing uptime', async () => {
  const world = await seed({ nodeIds: ['sn1', 'sn2'] });
  const adapter = makeAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });
  const service = createManagerService({ store: world.store, adapters, config: world.config, clock: world.clock.now, sleep: world.clock.sleep });

  const first = await service.statusBot('primebot');
  assert.equal(first.ok, true);
  assert.equal(first.nodes[0].uptimeMs, 0);
  assert.equal(first.nodes[0].identityVerified, true);

  world.clock.advance(90_000);
  const second = await service.statusBot('primebot');
  assert.equal(second.nodes[0].uptimeMs, 90_000);
  assert.equal(second.nodes[0].onlineSince, first.nodes[0].onlineSince);
});

test('the memory store refuses a second root operation for the same bot', async () => {
  const world = await seed();
  await world.store.createOperations([{ botId: 'primebot', nodeId: 'sn1', scope: 'node', action: 'restart', state: 'pending' }]);
  await assert.rejects(
    () => world.store.createOperations([{ botId: 'primebot', nodeId: 'sn2', scope: 'node', action: 'restart', state: 'pending' }]),
    DuplicateOperationError,
  );
});

test('the confirmation is one-time and bound to the actor and guild', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });
  const service = createManagerService({ store: world.store, adapters, config: world.config, clock: world.clock.now, sleep: world.clock.sleep });

  const started = await service.beginRestart({ botId: 'primebot', nodeId: 'sn1', actor: world.actor });
  assert.equal(started.ok, true);

  const wrongActor = await service.confirmRestart({ jti: started.confirmation.jti, actor: world.moderator });
  assert.equal(wrongActor.ok, false);
  assert.equal(wrongActor.code, 'confirmation_wrong_actor');

  const wrongGuild = await service.confirmRestart({
    jti: started.confirmation.jti,
    actor: { ...world.actor, guildId: '999999999999999999' },
  });
  assert.equal(wrongGuild.ok, false);
  assert.equal(wrongGuild.code, 'confirmation_wrong_guild');

  const accepted = await service.confirmRestart({ jti: started.confirmation.jti, actor: world.actor });
  assert.equal(accepted.ok, true);

  const replay = await service.confirmRestart({ jti: started.confirmation.jti, actor: world.actor });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'confirmation_unknown_confirmation');

  const expired = await world.store.createConfirmation({
    actorId: world.actor.userId,
    guildId: GUILD,
    action: 'restart',
    botId: 'primebot',
    nodeId: 'sn1',
    expiresAt: new Date(Date.now() - 1000).toISOString(),
  });
  const expiredResult = await world.store.consumeConfirmation(expired.jti, {
    actorId: world.actor.userId,
    guildId: GUILD,
  });
  assert.equal(expiredResult.reason, 'expired_confirmation');
});

test('a snake_case registry entry registers through the service', async () => {
  const store = createMemoryStore({ secretBox: createSecretBox('k'.repeat(64)) });
  const adapters = createAdapterRegistry();
  const config = {
    supportGuildId: GUILD,
    ownerIds: [OWNER],
    staffUserIds: [STAFF],
    staffRoleIds: [],
    defaultCooldownSeconds: 0,
    healthTimeoutMs: 200,
    recoveryTimeoutMs: 1000,
    recoveryPollMs: 10,
    confirmationTtlMs: 60_000,
    statusConcurrency: 2,
  };
  const service = createManagerService({ store, adapters, config });

  const result = await service.registerBot(
    {
      bot_id: 'snakebot',
      bot_name: 'Snake Bot',
      discord_application_id: '987654321098765432',
      hosting_provider: 'wispbyte',
      management_adapter: 'wispbyte',
      nodes: [{ node_id: 'ws1', config: { healthUrl: 'https://snake.example/health' } }],
    },
    { system: true, tag: 'cli' },
  );

  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.bot.botId, 'snakebot');
  assert.deepEqual(result.bot.nodes.map((node) => node.nodeId), ['ws1']);
});

test('a restart on one bot leaves another bot and its nodes untouched', async () => {
  const world = await seed({ nodeIds: ['sn1', 'sn2'] });
  const otherRuntimes = { an1: makeRuntime(), an2: makeRuntime() };
  const otherBot = makeBot(['an1', 'an2']);
  await world.store.upsertBot({
    ...otherBot,
    botId: 'otherbot',
    botName: 'Other Bot',
    nodes: otherBot.nodes.map((node, index) => ({ ...node, botId: 'otherbot', nodeId: `an${index + 1}` })),
  });

  const adapter = makeAdapter({ ...world.runtimes, ...otherRuntimes });
  const adapters = createAdapterRegistry({ adapters: [adapter] });
  const bot = await loadBot(world);
  const result = await restartNode({ ...params(world, adapters, { bot }), nodeId: 'sn1' });

  assert.equal(result.ok, true);
  assert.deepEqual(adapter.calls.map((call) => call.nodeId), ['sn1']);
  assert.deepEqual(await world.store.listOperations({ botId: 'otherbot' }), []);
  assert.equal((await world.store.getBot('otherbot')).nodes[0].nodeId, 'an1');
});

/** A docker-like adapter that can also start, stop and reset containers. */
function makeContainerAdapter(runtimes, { onStart = null, onStop = null } = {}) {
  const calls = [];
  const adapter = {
    id: 'docker-engine',
    supportsGracefulRestart: false,
    supportsExternalRestart: true,
    supportsExternalStart: true,
    supportsReset: true,
    calls,
    describe: () => ({ id: 'docker-engine' }),
    async getStatus(node) {
      return runtimes[node.nodeId]?.container || { state: 'unknown', detail: 'no_container_api' };
    },
    async getHealth(node) {
      return runtimes[node.nodeId]?.probe() || { configured: false };
    },
    async restart(node) {
      calls.push({ op: 'restart', node: node.nodeId });
      runtimes[node.nodeId].online = true;
      runtimes[node.nodeId].container = { State: { Running: true, Status: 'running' } };
      return { ok: true, mode: 'external' };
    },
    async start(node) {
      calls.push({ op: 'start', node: node.nodeId });
      if (onStart) return onStart(node, adapter);
      runtimes[node.nodeId].online = true;
      runtimes[node.nodeId].container = { State: { Running: true, Status: 'running' } };
      return { ok: true, mode: 'start' };
    },
    async stop(node) {
      calls.push({ op: 'stop', node: node.nodeId });
      if (onStop) return onStop(node, adapter);
      runtimes[node.nodeId].online = false;
      runtimes[node.nodeId].container = { State: { Running: false, Status: 'exited' } };
      return { ok: true, mode: 'stop' };
    },
  };
  return adapter;
}

test('an offline node is started through an adapter with external start, never over HTTP', async () => {
  const world = await seed({ adapter: 'docker-engine',
    runtimes: { sn1: makeRuntime({ online: false, container: { State: { Running: false, Status: 'exited' } } }) },
  });
  const adapter = makeContainerAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await startNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, true);
  assert.equal(result.code, 'started');
  assert.equal(result.mechanism, 'start');
  assert.deepEqual(adapter.calls.map((call) => call.op), ['start']);

  const [operation] = await world.store.listOperations({ botId: 'primebot' });
  assert.equal(operation.action, 'start');
  assert.equal(operation.state, 'succeeded');
  assert.equal(operation.code, 'started');
});

test('starting an already-online node is a no-op and starts no second instance', async () => {
  const world = await seed({ adapter: 'docker-engine',  });
  const adapter = makeContainerAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await startNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, true);
  assert.equal(result.code, 'already_running');
  assert.equal(result.mechanism, null);
  assert.deepEqual(adapter.calls, [], 'no second instance is ever started');
});

test('an adapter without external start refuses to start an offline node', async () => {
  const world = await seed({
    runtimes: { sn1: makeRuntime({ online: false, container: { State: { Running: false, Status: 'exited' } } }) },
  });
  const adapter = makeAdapter(world.runtimes, { graceful: true, external: false });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await startNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'start_unsupported');
  assert.equal(result.capabilityUnavailable, true);
  assert.deepEqual(adapter.calls, []);
});

test('reset stops and restarts through the hosting controller when supported', async () => {
  const world = await seed({ adapter: 'docker-engine',  });
  const adapter = makeContainerAdapter(world.runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await resetNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, true);
  assert.equal(result.code, 'reset');
  assert.equal(result.mechanism, 'reset');
  assert.deepEqual(adapter.calls.map((call) => call.op), ['stop', 'start']);

  const [operation] = await world.store.listOperations({ botId: 'primebot' });
  assert.equal(operation.action, 'reset');
  assert.equal(operation.state, 'succeeded');
  assert.equal(operation.code, 'reset');
});

test('an adapter without reset support refuses a reset without touching the node', async () => {
  const world = await seed();
  const adapter = makeAdapter(world.runtimes, { graceful: true, external: true });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await resetNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'reset_unsupported');
  assert.equal(result.capabilityUnavailable, true);
  assert.deepEqual(adapter.calls, []);
});

test('a reset that fails to stop the container aborts with stop_failed', async () => {
  const world = await seed({ adapter: 'docker-engine',  });
  const adapter = makeContainerAdapter(world.runtimes, { onStop: () => ({ ok: false, reason: 'container_api_rejected' }) });
  const adapters = createAdapterRegistry({ adapters: [adapter] });

  const result = await resetNode(params(world, adapters, { bot: await loadBot(world), nodeId: 'sn1' }));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'stop_failed');
  assert.deepEqual(adapter.calls.map((call) => call.op), ['stop'], 'a failed stop never restarts the node');
});
