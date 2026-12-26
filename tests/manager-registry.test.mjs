/**
 * The managed-bot registry.
 *
 * These tests pin the shape `/register-bot` and the registry file share, the
 * stable slug rules (never a Discord username), the readiness report that keeps
 * an unconfigured node honest, and the public view that has to strip every
 * credential and URL before an embed can see it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const {
  validateBotRecord,
  validateNodeRecord,
  nodeReadiness,
  publicBotView,
  normalizeRegistryDocument,
  parseRegistryFile,
  isValidBotId,
} = await import('../manager/lib/registry-logic.js');

const ADAPTERS = ['http-graceful', 'docker-engine', 'wispbyte', 'manual'];

function primebot(overrides = {}) {
  return {
    botId: 'primebot',
    botName: 'PrimeBot',
    discordApplicationId: '123456789012345678',
    hostingProvider: 'wispbyte',
    managementAdapter: 'http-graceful',
    nodes: [{ nodeId: 'sn1' }, { nodeId: 'sn2' }, { nodeId: 'sn3' }],
    ...overrides,
  };
}

test('a complete registration is valid and keyed by the slug', () => {
  const result = validateBotRecord(primebot(), { adapterIds: ADAPTERS });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.value.botId, 'primebot');
  assert.deepEqual(result.value.nodes.map((node) => node.nodeId), ['sn1', 'sn2', 'sn3']);
  assert.equal(result.value.enabled, true);
  assert.equal(result.value.cooldownSeconds, 60);
});

test('ids are slugs, never Discord usernames', () => {
  assert.equal(isValidBotId('primebot'), true);
  assert.equal(isValidBotId('prime_bot-2'), true);
  assert.equal(isValidBotId('PrimeBot'), true, 'uppercase is normalised, not accepted verbatim');
  assert.equal(isValidBotId('PrimeBot#4913'), false);
  assert.equal(isValidBotId('prime bot'), false);
  assert.equal(isValidBotId(''), false);

  const result = validateBotRecord(primebot({ botId: 'PrimeBot', botName: 'PrimeBot' }), { adapterIds: ADAPTERS });
  assert.equal(result.ok, true);
  assert.equal(result.value.botId, 'primebot');
});

test('a registration without nodes is refused', () => {
  const result = validateBotRecord(primebot({ nodes: [] }), { adapterIds: ADAPTERS });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === 'missing_nodes'));
});

test('duplicate node ids are refused', () => {
  const result = validateBotRecord(primebot({ nodes: [{ nodeId: 'sn1' }, { nodeId: 'sn1' }] }), { adapterIds: ADAPTERS });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === 'duplicate_node_id'));
});

test('an unknown adapter is refused, and only registered adapters are accepted', () => {
  const unknown = validateBotRecord(primebot({ managementAdapter: 'wispbyte-restart-api' }), { adapterIds: ADAPTERS });
  assert.equal(unknown.ok, false);
  assert.ok(unknown.errors.some((entry) => entry.code === 'unknown_adapter'));

  const nodeUnknown = validateNodeRecord('primebot', { nodeId: 'sn1', adapter: 'invented' }, { adapterIds: ADAPTERS });
  assert.equal(nodeUnknown.ok, false);
  assert.ok(nodeUnknown.errors.some((entry) => entry.code === 'unknown_adapter'));
});

test('a mistyped configuration key is refused instead of silently ignored', () => {
  const result = validateNodeRecord('primebot', {
    nodeId: 'sn1',
    config: { helthUrl: 'https://node.example/health' },
  }, { adapterIds: ADAPTERS });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((entry) => entry.code === 'unknown_config_key'));
});

test('health and management URLs have to be http(s)', () => {
  const result = validateNodeRecord('primebot', {
    nodeId: 'sn1',
    config: { healthUrl: 'file:///etc/passwd', managementUrl: 'javascript:alert(1)' },
  }, { adapterIds: ADAPTERS });
  assert.equal(result.ok, false);
  assert.equal(result.errors.filter((entry) => entry.code === 'invalid_url').length, 2);
});

test('readiness distinguishes "not configured yet" from "cannot restart"', () => {
  const http = nodeReadiness({ nodeId: 'sn1', adapter: 'http-graceful', config: {}, credentials: {} }, { managementAdapter: 'http-graceful' });
  assert.deepEqual(http.issues, ['missing_health_url', 'missing_management_url', 'missing_signing_secret']);
  assert.equal(http.gracefulRestartAdapter, true);
  assert.equal(http.externalRestartAdapter, false);

  const docker = nodeReadiness(
    { nodeId: 'sn1', adapter: 'docker-engine', config: { healthUrl: 'https://n/health', containerId: 'abc', dockerHost: 'unix:///var/run/docker.sock' }, credentials: {} },
    { managementAdapter: 'docker-engine' },
  );
  assert.deepEqual(docker.issues, []);
  assert.equal(docker.externalRestartAdapter, true);

  const wisp = nodeReadiness({ nodeId: 'sn1', adapter: 'wispbyte', config: { healthUrl: 'https://n/health' }, credentials: {} }, { managementAdapter: 'wispbyte' });
  assert.equal(wisp.externalRestartAdapter, false);
  assert.equal(wisp.gracefulRestartAdapter, false);
});

test('the public view carries no credential and no URL', () => {
  const registration = validateBotRecord(
    primebot({
      nodes: [
        {
          nodeId: 'sn1',
          config: { healthUrl: 'https://node.example/health?token=health-token', managementUrl: 'https://node.example/restart?key=manage-key', expectedApplicationId: '123456789012345678' },
          credentials: { signingSecret: 'super-secret-signing-value' },
        },
        { nodeId: 'sn2' },
        { nodeId: 'sn3' },
      ],
    }),
    { adapterIds: ADAPTERS },
  );
  assert.equal(registration.ok, true, JSON.stringify(registration.errors));

  const view = JSON.stringify(publicBotView(registration.value));
  for (const secret of ['super-secret-signing-value', 'health-token', 'manage-key', 'https://node.example']) {
    assert.equal(view.includes(secret), false, `public view leaked ${secret}`);
  }
  assert.match(view, /sn1/);
  assert.match(view, /primebot/);
});

test('a registry document may be a list, a bots list, or a map with node maps', () => {
  const fromMap = normalizeRegistryDocument({
    primebot: {
      bot_name: 'PrimeBot',
      discord_application_id: '123456789012345678',
      hosting_provider: 'wispbyte',
      management_adapter: 'wispbyte',
      nodes: {
        sn1: { config: { healthUrl: 'https://sn1.example/health' } },
        sn2: {},
      },
    },
  });
  assert.equal(fromMap.length, 1);
  assert.equal(fromMap[0].botId, 'primebot');
  assert.deepEqual(fromMap[0].nodes.map((node) => node.nodeId), ['sn1', 'sn2']);

  const fromList = normalizeRegistryDocument({ bots: [primebot()] });
  assert.equal(fromList.length, 1);

  const fromArray = normalizeRegistryDocument([primebot(), primebot({ botId: 'otherbot' })]);
  assert.equal(fromArray.length, 2);

  const arrayWithNodeMap = normalizeRegistryDocument({
    bots: [{ bot_id: 'primebot', nodes: { sn1: {}, sn2: { config: { healthUrl: 'https://sn2.example/health' } } } }],
  });
  assert.deepEqual(arrayWithNodeMap[0].nodes.map((node) => node.nodeId), ['sn1', 'sn2']);
});

test('the documented example registry is actually valid', () => {
  const parsed = parseRegistryFile(readFileSync(resolve(root, 'manager/registry.example.json'), 'utf8'));
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  assert.ok(parsed.entries.length >= 2);
  for (const entry of parsed.entries) {
    const result = validateBotRecord(entry, { adapterIds: ADAPTERS });
    assert.equal(result.ok, true, `${entry.bot_id || entry.botId}: ${JSON.stringify(result.errors)}`);
  }
});

test('a malformed registry file fails with a message, not a stack trace', () => {
  const parsed = parseRegistryFile('{ not json');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errors[0].code, 'invalid_json');
  assert.equal(parseRegistryFile('{}').ok, false);
});
