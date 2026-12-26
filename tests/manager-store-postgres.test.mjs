/**
 * The real management database.
 *
 * Skipped unless a scratch Postgres is provided (`MANAGER_DATABASE_URL` or,
 * falling back, `DATABASE_URL`). The manager's tables are all `manager_*`, so
 * pointing it at the application database is safe and is the supported way to
 * run it; the test deletes every row it inserts in `finally`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import postgres from 'postgres';
import { createPostgresStore } from '../manager/lib/store-postgres.js';
import { createSecretBox } from '../manager/lib/crypto.js';
import { DuplicateOperationError } from '../manager/lib/store-memory.js';
import { normalizeDatabaseUrl, sslOptionForUrl } from '../api/_lib/db-url.js';
import { resolveDatabaseUrl } from '../manager/lib/config.js';

const DATABASE_URL = resolveDatabaseUrl(process.env);

test('the Postgres store seals credentials, serialises operations and keeps the audit', { skip: !DATABASE_URL }, async () => {
  const botId = `mgr-test-${Date.now().toString(36)}`;
  const secretBox = createSecretBox('p'.repeat(64));
  const store = createPostgresStore({ databaseUrl: DATABASE_URL, secretBox });
  const sql = postgres(normalizeDatabaseUrl(DATABASE_URL), { ssl: sslOptionForUrl(DATABASE_URL), max: 2 });

  try {
    await store.ensureSchema();

    const saved = await store.upsertBot({
      botId,
      botName: 'Manager Test Bot',
      discordApplicationId: '123456789012345678',
      hostingProvider: 'docker',
      managementAdapter: 'docker-engine',
      enabled: true,
      cooldownSeconds: 30,
      authorizedUserIds: ['444444444444444444'],
      authorizedRoleIds: [],
      nodes: [
        {
          nodeId: 'sn1',
          adapter: null,
          config: { healthUrl: 'https://sn1.example/health', expectedApplicationId: '123456789012345678', containerId: 'abc', dockerHost: 'unix:///var/run/docker.sock' },
          credentials: { signingSecret: 'real-signing-secret', dockerKey: 'private-key-material' },
          position: 0,
        },
        { nodeId: 'sn2', adapter: null, config: {}, credentials: {}, position: 1 },
      ],
    });

    assert.equal(saved.botId, botId);
    assert.equal(saved.nodes.length, 2);
    assert.equal(saved.nodes[0].credentials.signingSecret, 'real-signing-secret');

    const raw = await store.rawBotCredentials(botId, 'sn1');
    assert.match(raw, /^v1:/);
    assert.equal(raw.includes('real-signing-secret'), false);
    assert.equal(raw.includes('private-key-material'), false);

    const reloaded = await store.getBot(botId);
    assert.deepEqual(reloaded.nodes[0].credentials, { signingSecret: 'real-signing-secret', dockerKey: 'private-key-material' });

    await store.createOperations([{ botId, nodeId: 'sn1', scope: 'node', action: 'restart', state: 'pending', requestedBy: '444444444444444444' }]);
    await assert.rejects(
      () => store.createOperations([{ botId, nodeId: 'sn2', scope: 'node', action: 'restart', state: 'pending' }]),
      DuplicateOperationError,
    );

    const [active] = await store.findActiveOperationsForBot(botId);
    await store.completeOperation(active.id, { state: 'succeeded', code: 'restarted', mechanism: 'external', result: { nodeId: 'sn1' } });
    const [finished] = await store.listOperations({ botId });
    assert.equal(finished.state, 'succeeded');
    assert.equal(finished.mechanism, 'external');

    const first = await store.saveNodeStatus({ botId, nodeId: 'sn1', state: 'online', layer: 'none', checkedAt: '2026-01-01T00:00:00.000Z' });
    const second = await store.saveNodeStatus({ botId, nodeId: 'sn1', state: 'online', layer: 'none', checkedAt: '2026-01-01T00:01:00.000Z' });
    assert.equal(second.onlineSince, first.onlineSince, 'uptime is anchored to the first online observation');
    const down = await store.saveNodeStatus({ botId, nodeId: 'sn1', state: 'stopped', layer: 'container', checkedAt: '2026-01-01T00:02:00.000Z' });
    assert.equal(down.onlineSince, null);
    assert.equal(down.lastOnlineAt, '2026-01-01T00:01:00.000Z');

    await store.recordAudit({ action: 'restart', botId, nodeId: 'sn1', outcome: 'succeeded', code: 'restarted', actorId: '444444444444444444', actorTag: 'staff#0001' });
    const audit = await store.listAudit({ botId, limit: 5 });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].actorTag, 'staff#0001');

    const confirmation = await store.createConfirmation({
      actorId: '444444444444444444',
      guildId: '111111111111111111',
      action: 'restart',
      botId,
      nodeId: 'sn1',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal((await store.peekConfirmation(confirmation.jti)).actorId, '444444444444444444');
    assert.equal((await store.consumeConfirmation(confirmation.jti, { actorId: '9', guildId: '111111111111111111' })).reason, 'wrong_actor');
    assert.equal((await store.consumeConfirmation(confirmation.jti, { actorId: '444444444444444444', guildId: '111111111111111111' })).ok, true);
    assert.equal((await store.consumeConfirmation(confirmation.jti, { actorId: '444444444444444444', guildId: '111111111111111111' })).reason, 'unknown_confirmation');
  } finally {
    await store.removeBot(botId);
    await sql`DELETE FROM manager_operations WHERE bot_id = ${botId}`;
    await sql`DELETE FROM manager_audit_log WHERE bot_id = ${botId}`;
    await sql`DELETE FROM manager_confirmations WHERE bot_id = ${botId}`;
    await sql.end({ timeout: 5 });
    await store.close();
  }
});
