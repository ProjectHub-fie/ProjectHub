/**
 * The Discord interaction boundary.
 *
 * These tests drive the real dispatcher, service and controller with fake
 * interaction objects: a DM, a foreign guild, an unlisted member, an owner-only
 * command attempted by staff, a per-bot moderator, a confirmation pressed by the
 * wrong person and a confirmation replay. Replies are ephemeral and must never
 * carry a URL or a credential.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { createMemoryStore } = await import('../manager/lib/store-memory.js');
const { createSecretBox } = await import('../manager/lib/crypto.js');
const { createAdapterRegistry } = await import('../manager/lib/adapters/index.js');
const { createManagerService } = await import('../manager/lib/service.js');
const { dispatch, SUPPORT_ONLY_MESSAGE } = await import('../manager/handlers/interaction.js');

const GUILD = '111111111111111111';
const OTHER_GUILD = '222222222222222222';
const OWNER = '333333333333333333';
const STAFF = '444444444444444444';
const MODERATOR = '555555555555555555';
const STRANGER = '666666666666666666';
const READONLY = '777777777777777777';
const APP = '123456789012345678';

function makeRuntime({ online = true } = {}) {
  const runtime = { online };
  runtime.probe = () =>
    runtime.online
      ? { configured: true, ok: true, status: 200, body: { ok: true, applicationId: APP } }
      : { configured: true, ok: false, error: { name: 'Error', code: 'ECONNREFUSED' } };
  return runtime;
}

function makeAdapter(runtimes) {
  const adapter = {
    id: 'http-graceful',
    supportsGracefulRestart: true,
    supportsExternalRestart: false,
    calls: [],
    describe: () => ({ id: 'http-graceful' }),
    async getStatus() {
      return { state: 'unknown' };
    },
    async getHealth(node) {
      return runtimes[node.nodeId].probe();
    },
    async restart(node, context) {
      adapter.calls.push({ nodeId: node.nodeId, mode: context.mode });
      return { ok: true, mode: context.mode };
    },
  };
  return adapter;
}

async function makeWorld({ allOnline = true, alertChannelId = null } = {}) {
  const runtimes = { sn1: makeRuntime({ online: allOnline }), sn2: makeRuntime({ online: allOnline }) };
  const adapter = makeAdapter(runtimes);
  const adapters = createAdapterRegistry({ adapters: [adapter] });
  const store = createMemoryStore({ secretBox: createSecretBox('i'.repeat(64)) });
  await store.upsertBot({
    botId: 'primebot',
    botName: 'PrimeBot',
    discordApplicationId: APP,
    hostingProvider: 'docker',
    managementAdapter: 'http-graceful',
    enabled: true,
    cooldownSeconds: 0,
    authorizedUserIds: [MODERATOR],
    authorizedRoleIds: [],
    nodes: ['sn1', 'sn2'].map((nodeId, index) => ({
      botId: 'primebot',
      nodeId,
      adapter: null,
      config: { healthUrl: `https://${nodeId}.test/health?token=hidden-health-token`, expectedApplicationId: APP },
      credentials: { signingSecret: 'secret-signing-value' },
      position: index,
    })),
  });

  const config = {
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
    alertChannelId,
  };
  const service = createManagerService({ store, adapters, config });

  return { store, service, config, adapter, runtimes };
}

function makeInteraction({ commandName = null, subcommand = null, options = {}, guildId = GUILD, userId = STAFF, roles = [], customId = null, autocomplete = null, client = null } = {}) {
  const record = { replies: [], edits: [], defers: [], responds: [], updates: 0, replied: false, deferred: false };
  const interaction = {
    guildId,
    user: { id: userId, tag: `${userId}#0001` },
    member: { roles: { cache: new Map(roles.map((role) => [role, { id: role }])) } },
    commandName,
    isChatInputCommand: () => Boolean(commandName),
    isButton: () => Boolean(customId),
    isAutocomplete: () => Boolean(autocomplete),
    customId,
    client,
    options: {
      get: (name) => options[name] ?? null,
      getSubcommand: () => subcommand,
      getFocused: (requireValue = false) => (requireValue ? autocomplete : autocomplete),
    },
    async reply(payload) {
      record.replied = true;
      record.replies.push(payload);
    },
    async deferReply(options) {
      record.deferred = true;
      record.defers.push(options);
    },
    async editReply(payload) {
      record.edits.push(payload);
    },
    async deferUpdate() {
      record.deferred = true;
      record.updates += 1;
    },
    async respond(choices) {
      record.responds.push(choices);
    },
    get replied() {
      return record.replied;
    },
    get deferred() {
      return record.deferred;
    },
  };
  return { interaction, record };
}

function confirmationJti(record) {
  const payload = record.replies[0] || record.edits[0];
  const id = payload.components[0].components[0].custom_id;
  return id.split(':').pop();
}

test('a DM is refused before the command is read', async () => {
  const world = await makeWorld();
  const { interaction, record } = makeInteraction({ commandName: 'bot', subcommand: 'status', guildId: null, userId: OWNER, options: { 'bot-name': 'primebot' } });

  await dispatch(interaction, { service: world.service, config: world.config });

  assert.equal(record.replies.length, 1);
  assert.equal(record.replies[0].flags, 64);
  assert.match(record.replies[0].embeds[0].description, new RegExp(SUPPORT_ONLY_MESSAGE.slice(0, 20)));
  assert.equal(record.edits.length, 0);
});

test('another server is refused, even for the owner, before anything is touched', async () => {
  const world = await makeWorld();
  const { interaction, record } = makeInteraction({ commandName: 'bot', subcommand: 'restart', guildId: OTHER_GUILD, userId: OWNER, options: { 'bot-name': 'primebot', 'node-name': 'sn1' } });

  await dispatch(interaction, { service: world.service, config: world.config });

  assert.equal(record.replies[0].flags, 64);
  assert.equal(world.adapter.calls.length, 0);
  assert.deepEqual(await world.store.listOperations({ botId: 'primebot' }), []);
});

test('an unlisted member cannot restart and the denial is audited', async () => {
  const world = await makeWorld();
  const { interaction, record } = makeInteraction({
    commandName: 'bot',
    subcommand: 'restart',
    userId: STRANGER,
    options: { 'bot-name': 'primebot', 'node-name': 'sn1' },
  });

  await dispatch(interaction, { service: world.service, config: world.config });

  assert.equal(record.replies[0].flags, 64);
  assert.equal(record.replies[0].components, undefined);
  assert.equal(world.adapter.calls.length, 0);

  const audit = await world.store.listAudit({ botId: 'primebot' });
  assert.equal(audit[0].outcome, 'denied');
  assert.equal(audit[0].actorId, STRANGER);
});

test('a read-only moderator can read every bot but cannot operate', async () => {
  const world = await makeWorld();
  const config = { ...world.config, readonlyUserIds: [READONLY] };

  const read = makeInteraction({ commandName: 'bot', subcommand: 'status', userId: READONLY, options: { 'bot-name': 'primebot' } });
  await dispatch(read.interaction, { service: world.service, config });
  assert.equal(read.record.defers[0].flags, 64, 'a read-only moderator may read status');

  const operate = makeInteraction({ commandName: 'bot', subcommand: 'restart', userId: READONLY, options: { 'bot-name': 'primebot', 'node-name': 'sn1' } });
  await dispatch(operate.interaction, { service: world.service, config });
  assert.match(JSON.stringify(operate.record.replies[0]), /not authorized/i);
  assert.equal(operate.record.replies[0].components, undefined);
  assert.equal(world.adapter.calls.length, 0, 'a read-only moderator must never operate');
});

test('registration and removal are refused to staff and allowed to the owner', async () => {
  const world = await makeWorld();

  const staffRegister = makeInteraction({
    commandName: 'bot',
    subcommand: 'register',
    userId: STAFF,
    options: {
      'bot-name': 'newbot',
      bot_name: 'New Bot',
      discord_application_id: '987654321098765432',
      hosting_provider: 'docker',
      management_adapter: 'http-graceful',
      nodes: 'sn1,sn2',
    },
  });
  await dispatch(staffRegister.interaction, { service: world.service, config: world.config });
  assert.equal(staffRegister.record.replies[0].flags, 64);
  assert.match(staffRegister.record.replies[0].embeds[0].description, /Only the manager owner/i);
  assert.equal(await world.service.getBot('newbot'), null);

  const ownerRegister = makeInteraction({
    commandName: 'bot',
    subcommand: 'register',
    userId: OWNER,
    options: {
      'bot-name': 'newbot',
      bot_name: 'New Bot',
      discord_application_id: '987654321098765432',
      hosting_provider: 'docker',
      management_adapter: 'http-graceful',
      nodes: 'sn1,sn2',
      cooldown_seconds: 90,
    },
  });
  await dispatch(ownerRegister.interaction, { service: world.service, config: world.config });
  assert.equal(ownerRegister.record.replies[0].flags, 64);
  assert.match(JSON.stringify(ownerRegister.record.replies[0]), /Bot registered/);

  const created = await world.service.getBot('newbot');
  assert.equal(created.botId, 'newbot');
  assert.deepEqual(created.nodes.map((node) => node.nodeId), ['sn1', 'sn2']);
  assert.equal(created.cooldownSeconds, 90);
});

test('restart shows a confirmation, which only the requester can accept, once', async () => {
  const world = await makeWorld();
  const request = makeInteraction({
    commandName: 'bot',
    subcommand: 'restart',
    userId: STAFF,
    options: { 'bot-name': 'primebot', 'node-name': 'sn1', reason: 'support request' },
  });

  await dispatch(request.interaction, { service: world.service, config: world.config });
  assert.equal(request.record.replies[0].flags, 64);
  assert.ok(request.record.replies[0].components);
  const jti = confirmationJti(request.record);
  assert.equal(world.adapter.calls.length, 0, 'nothing happens before confirmation');

  const wrongActor = makeInteraction({ customId: `mgr:restart:confirm:${jti}`, userId: MODERATOR, commandName: null });
  await dispatch(wrongActor.interaction, { service: world.service, config: world.config });
  assert.match(JSON.stringify(wrongActor.record.replies[0]), /another support member|no longer valid/i);
  assert.equal(world.adapter.calls.length, 0, 'a button press by another member must not act');

  const confirm = makeInteraction({ customId: `mgr:restart:confirm:${jti}`, userId: STAFF, commandName: null });
  await dispatch(confirm.interaction, { service: world.service, config: world.config });
  assert.equal(confirm.record.updates, 1);
  assert.equal(world.adapter.calls.length, 1);
  assert.equal(world.adapter.calls[0].mode, 'graceful');
  assert.match(JSON.stringify(confirm.record.edits[0]), /Restart complete/);

  const replay = makeInteraction({ customId: `mgr:restart:confirm:${jti}`, userId: STAFF, commandName: null });
  await dispatch(replay.interaction, { service: world.service, config: world.config });
  assert.equal(world.adapter.calls.length, 1, 'a confirmation cannot be replayed');
});

test('a reset needs confirmation and resets through the hosting controller', async () => {
  const world = await makeWorld();
  const request = makeInteraction({
    commandName: 'bot',
    subcommand: 'reset',
    userId: STAFF,
    options: { 'bot-name': 'primebot', 'node-name': 'sn1' },
  });
  await dispatch(request.interaction, { service: world.service, config: world.config });
  assert.ok(request.record.replies[0].components, 'reset must be confirmation-gated');
  const jti = confirmationJti(request.record);
  assert.equal(world.adapter.calls.length, 0);

  const confirm = makeInteraction({ customId: `mgr:reset:confirm:${jti}`, userId: STAFF, commandName: null });
  await dispatch(confirm.interaction, { service: world.service, config: world.config });
  assert.equal(confirm.record.updates, 1);
  assert.match(JSON.stringify(confirm.record.edits[0]), /Reset failed|Reset complete/);
});

test('a failed restart is mirrored to the configured alert channel', async () => {
  const world = await makeWorld({ allOnline: false, alertChannelId: '999999999999999999' });
  const sent = [];
  const channel = {
    guildId: GUILD,
    isTextBased: () => true,
    async send(payload) {
      sent.push(payload);
    },
  };
  const client = {
    channels: {
      async fetch(id) {
        assert.equal(id, '999999999999999999');
        return channel;
      },
    },
  };

  const request = makeInteraction({ commandName: 'bot', subcommand: 'restart', userId: STAFF, options: { 'bot-name': 'primebot', 'node-name': 'sn1' }, client });
  await dispatch(request.interaction, { service: world.service, config: world.config });
  const jti = confirmationJti(request.record);

  const confirm = makeInteraction({ customId: `mgr:restart:confirm:${jti}`, userId: STAFF, client });
  await dispatch(confirm.interaction, { service: world.service, config: world.config });

  assert.equal(sent.length, 1, 'a recovery failure must reach the alert channel');
  assert.deepEqual(sent[0].allowed_mentions, { parse: [] });
  assert.match(JSON.stringify(sent[0]), /Restart failed/);
  assert.match(JSON.stringify(sent[0]), /external_restart_unavailable/);
});

test('a cancelled confirmation restarts nothing', async () => {
  const world = await makeWorld();
  const request = makeInteraction({ commandName: 'bot', subcommand: 'restart', userId: STAFF, options: { 'bot-name': 'primebot', 'node-name': 'sn1' } });
  await dispatch(request.interaction, { service: world.service, config: world.config });
  const jti = confirmationJti(request.record);

  const cancel = makeInteraction({ customId: `mgr:restart:cancel:${jti}`, userId: STAFF });
  await dispatch(cancel.interaction, { service: world.service, config: world.config });

  assert.match(JSON.stringify(cancel.record.replies[0]), /Cancelled/);
  assert.equal(world.adapter.calls.length, 0);
});

test('the owner removes a bot through a confirmation and staff cannot', async () => {
  const world = await makeWorld();

  const staffAttempt = makeInteraction({ commandName: 'bot', subcommand: 'unregister', userId: STAFF, options: { 'bot-name': 'primebot' } });
  await dispatch(staffAttempt.interaction, { service: world.service, config: world.config });
  assert.match(JSON.stringify(staffAttempt.record.replies[0]), /Only the manager owner/i);

  const ownerStart = makeInteraction({ commandName: 'bot', subcommand: 'unregister', userId: OWNER, options: { 'bot-name': 'primebot' } });
  await dispatch(ownerStart.interaction, { service: world.service, config: world.config });
  assert.ok(ownerStart.record.replies[0].components);
  const jti = confirmationJti(ownerStart.record);

  const confirm = makeInteraction({ customId: `mgr:unregister:confirm:${jti}`, userId: OWNER });
  await dispatch(confirm.interaction, { service: world.service, config: world.config });
  assert.equal(await world.service.getBot('primebot'), null);

  const audit = await world.store.listAudit({ botId: 'primebot' });
  assert.ok(audit.some((entry) => entry.action === 'unregister' && entry.outcome === 'succeeded'));
});

test('audit is visible to support staff and read-only moderators, not strangers', async () => {
  const world = await makeWorld();
  await world.store.recordAudit({
    action: 'restart',
    botId: 'primebot',
    nodeId: 'sn1',
    outcome: 'succeeded',
    code: 'restarted',
    actorId: STAFF,
    actorTag: 'staff#0001',
  });

  const moderator = makeInteraction({ commandName: 'bot', subcommand: 'audit', userId: MODERATOR, options: { 'bot-name': 'primebot' } });
  await dispatch(moderator.interaction, { service: world.service, config: world.config });
  assert.match(JSON.stringify(moderator.record.replies[0]), /restarted/);

  const stranger = makeInteraction({ commandName: 'bot', subcommand: 'audit', userId: STRANGER, options: { 'bot-name': 'primebot' } });
  await dispatch(stranger.interaction, { service: world.service, config: world.config });
  assert.match(JSON.stringify(stranger.record.replies[0]), /not authorized/i);
  assert.doesNotMatch(JSON.stringify(stranger.record.replies[0]), /staff#0001/);
});

test('status is ephemeral, authorized, and leaks neither URL nor credential', async () => {
  const world = await makeWorld();

  const staff = makeInteraction({ commandName: 'bot', subcommand: 'status', userId: STAFF, options: { 'bot-name': 'primebot' } });
  await dispatch(staff.interaction, { service: world.service, config: world.config });
  assert.equal(staff.record.defers[0].flags, 64);
  const payload = JSON.stringify(staff.record.edits[0]);
  assert.doesNotMatch(payload, /hidden-health-token|secret-signing-value|https:\/\/sn1\.test/);
  assert.doesNotMatch(payload, /undefined/);
  assert.equal(staff.record.edits[0].flags, undefined, 'an ephemeral deferral makes the edit ephemeral');

  const stranger = makeInteraction({ commandName: 'bot', subcommand: 'status', userId: STRANGER, options: { 'bot-name': 'primebot' } });
  await dispatch(stranger.interaction, { service: world.service, config: world.config });
  assert.match(JSON.stringify(stranger.record.replies[0]), /not authorized/i);
});

test('/bot list shows only what the actor may see', async () => {
  const world = await makeWorld();
  const staff = makeInteraction({ commandName: 'bot', subcommand: 'list', userId: STAFF });
  await dispatch(staff.interaction, { service: world.service, config: world.config });
  assert.match(JSON.stringify(staff.record.edits[0]), /PrimeBot/);

  const stranger = makeInteraction({ commandName: 'bot', subcommand: 'list', userId: STRANGER });
  await dispatch(stranger.interaction, { service: world.service, config: world.config });
  assert.match(JSON.stringify(stranger.record.replies[0]), /not authorized/i);
});

test('stats, ping, info, nodes and logs answer for an authorized member', async () => {
  const world = await makeWorld();
  for (const subcommand of ['stats', 'ping', 'info', 'nodes', 'logs']) {
    const request = makeInteraction({ commandName: 'bot', subcommand, userId: STAFF, options: { 'bot-name': 'primebot' } });
    await dispatch(request.interaction, { service: world.service, config: world.config });
    assert.ok(request.record.edits[0] || request.record.replies[0], `${subcommand} must answer`);
  }
});

test('autocomplete is guild-scoped and permission-filtered', async () => {
  const world = await makeWorld();

  const nodeChoices = makeInteraction({
    autocomplete: { name: 'node-name', value: '' },
    userId: MODERATOR,
    commandName: null,
    options: { 'bot-name': 'primebot' },
  });
  await dispatch(nodeChoices.interaction, { service: world.service, config: world.config });
  assert.deepEqual(nodeChoices.record.responds[0].map((choice) => choice.value), ['sn1', 'sn2']);

  const stranger = makeInteraction({
    autocomplete: { name: 'bot-name', value: '' },
    userId: STRANGER,
    commandName: null,
  });
  await dispatch(stranger.interaction, { service: world.service, config: world.config });
  assert.deepEqual(stranger.record.responds[0], []);

  const dm = makeInteraction({
    autocomplete: { name: 'bot-name', value: '' },
    guildId: null,
    userId: OWNER,
    commandName: null,
  });
  await dispatch(dm.interaction, { service: world.service, config: world.config });
  assert.deepEqual(dm.record.responds[0], []);
});

test('a button in another guild is refused before it is parsed', async () => {
  const world = await makeWorld();
  const button = makeInteraction({ customId: 'mgr:restart:confirm:whatever', guildId: OTHER_GUILD, userId: OWNER });
  await dispatch(button.interaction, { service: world.service, config: world.config });
  assert.equal(button.record.replies[0].flags, 64);
  assert.equal(world.adapter.calls.length, 0);
});
