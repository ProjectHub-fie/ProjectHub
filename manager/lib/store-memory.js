/**
 * In-memory implementation of the management store.
 *
 * The Postgres store is what a deployment uses; this one exists so the restart
 * algorithm, the authorization rules and the interaction handler can be run for
 * real in the test suite without a database. It implements the same contract,
 * including sealing node credentials with the same secret box, so a test cannot
 * pass against behaviour the real store does not have.
 */
import { randomUUID } from 'node:crypto';

export const ACTIVE_STATES = ['pending', 'running'];
export const FINISHED_STATES = ['succeeded', 'failed'];

export class DuplicateOperationError extends Error {
  constructor(active = []) {
    super('another operation is already active for this bot');
    this.name = 'DuplicateOperationError';
    this.code = 'duplicate_operation';
    this.active = active;
  }
}

export function isActiveState(state) {
  return ACTIVE_STATES.includes(state);
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function assemble(stored, secretBox) {
  if (!stored) return null;
  return {
    ...clone({
      botId: stored.botId,
      botName: stored.botName,
      discordApplicationId: stored.discordApplicationId,
      hostingProvider: stored.hostingProvider,
      managementAdapter: stored.managementAdapter,
      enabled: stored.enabled,
      cooldownSeconds: stored.cooldownSeconds,
      authorizedUserIds: stored.authorizedUserIds,
      authorizedRoleIds: stored.authorizedRoleIds,
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    }),
    nodes: stored.nodes.map((node) => ({
      ...clone({
        botId: stored.botId,
        nodeId: node.nodeId,
        adapter: node.adapter,
        config: node.config,
        position: node.position,
      }),
      credentials: secretBox.open(node.credentialsSealed) || {},
    })),
  };
}

export function createMemoryStore({ secretBox, clock = () => new Date() } = {}) {
  if (!secretBox) throw new Error('createMemoryStore requires a secretBox');

  const bots = new Map();
  const operations = new Map();
  const statuses = new Map();
  const audit = [];
  const confirmations = new Map();

  const stamp = () => new Date(clock()).toISOString();

  function activeForBot(botId) {
    return [...operations.values()]
      .filter((operation) => operation.botId === botId && operation.scope !== 'child' && isActiveState(operation.state))
      .map(clone);
  }

  const store = {
    backend: 'memory',

    async ensureSchema() {},

    async upsertBot(record) {
      const at = stamp();
      const existing = bots.get(record.botId);
      const stored = {
        botId: record.botId,
        botName: record.botName,
        discordApplicationId: record.discordApplicationId,
        hostingProvider: record.hostingProvider,
        managementAdapter: record.managementAdapter,
        enabled: record.enabled !== false,
        cooldownSeconds: Number(record.cooldownSeconds ?? 60),
        authorizedUserIds: [...(record.authorizedUserIds || [])],
        authorizedRoleIds: [...(record.authorizedRoleIds || [])],
        createdAt: existing?.createdAt || at,
        updatedAt: at,
        nodes: (record.nodes || []).map((node, index) => ({
          nodeId: node.nodeId,
          adapter: node.adapter || null,
          config: clone(node.config || {}),
          position: Number.isFinite(node.position) ? node.position : index,
          credentialsSealed: secretBox.seal(node.credentials || null),
        })),
      };
      bots.set(record.botId, stored);
      return assemble(stored, secretBox);
    },

    async getBot(botId) {
      return assemble(bots.get(String(botId)) || null, secretBox);
    },

    async listBots() {
      return [...bots.values()].map((stored) => assemble(stored, secretBox));
    },

    async removeBot(botId) {
      const id = String(botId);
      const existed = bots.delete(id);
      for (const key of [...statuses.keys()]) {
        if (key.startsWith(`${id}:`)) statuses.delete(key);
      }
      return existed;
    },

    /** The sealed row, for asserting that credentials are not stored in clear. */
    async rawBotCredentials(botId, nodeId) {
      const stored = bots.get(String(botId));
      const node = stored?.nodes.find((entry) => entry.nodeId === String(nodeId));
      return node ? node.credentialsSealed : null;
    },

    async createOperations(entries = []) {
      const list = entries.map((entry) => ({
        id: entry.id || randomUUID(),
        botId: entry.botId,
        nodeId: entry.nodeId ?? null,
        scope: entry.scope || 'node',
        action: entry.action || 'restart',
        state: entry.state || 'pending',
        requestedBy: entry.requestedBy || null,
        requestedByTag: entry.requestedByTag || null,
        guildId: entry.guildId || null,
        reason: entry.reason || null,
        mechanism: null,
        code: null,
        result: null,
        createdAt: entry.createdAt || stamp(),
        startedAt: null,
        finishedAt: null,
      }));

      const locking = list.filter((entry) => entry.scope !== 'child');
      for (const entry of locking) {
        const active = activeForBot(entry.botId);
        if (active.length) throw new DuplicateOperationError(active);
      }

      for (const operation of list) operations.set(operation.id, operation);
      return list.map(clone);
    },

    async markOperationRunning(operationId) {
      const operation = operations.get(String(operationId));
      if (!operation) return null;
      operation.state = 'running';
      operation.startedAt = stamp();
      return clone(operation);
    },

    async completeOperation(operationId, patch = {}) {
      const operation = operations.get(String(operationId));
      if (!operation) return null;
      operation.state = patch.state || 'failed';
      operation.code = patch.code || null;
      operation.mechanism = patch.mechanism || null;
      operation.result = clone(patch.result || null);
      operation.finishedAt = stamp();
      return clone(operation);
    },

    async findActiveOperationsForBot(botId) {
      return activeForBot(String(botId));
    },

    async lastCompletedOperation(botId, nodeId = null) {
      const matches = [...operations.values()]
        .filter(
          (operation) =>
            operation.botId === String(botId) &&
            FINISHED_STATES.includes(operation.state) &&
            (nodeId == null || operation.nodeId === String(nodeId)),
        )
        .sort((left, right) => new Date(right.finishedAt || 0) - new Date(left.finishedAt || 0));
      return matches.length ? clone(matches[0]) : null;
    },

    async listOperations({ botId = null, limit = 20 } = {}) {
      return [...operations.values()]
        .filter((operation) => !botId || operation.botId === String(botId))
        .sort((left, right) => new Date(right.createdAt || 0) - new Date(left.createdAt || 0))
        .slice(0, limit)
        .map(clone);
    },

    async saveNodeStatus(record) {
      const key = `${record.botId}:${record.nodeId}`;
      const previous = statuses.get(key);
      const checkedAt = record.checkedAt || stamp();
      const online = record.state === 'online';
      const next = {
        botId: record.botId,
        nodeId: record.nodeId,
        state: record.state || 'unknown',
        layer: record.layer || 'none',
        detail: record.detail || null,
        identityVerified: Boolean(record.identityVerified),
        identityState: record.identityState || null,
        checkedAt,
        onlineSince: online ? previous?.onlineSince || checkedAt : null,
        lastOnlineAt: online ? checkedAt : previous?.lastOnlineAt || null,
      };
      statuses.set(key, next);
      return clone(next);
    },

    async getNodeStatus(botId, nodeId) {
      return clone(statuses.get(`${botId}:${nodeId}`) || null);
    },

    async listNodeStatuses(botId) {
      return [...statuses.values()].filter((status) => status.botId === String(botId)).map(clone);
    },

    async recordAudit(entry = {}) {
      const row = {
        id: entry.id || randomUUID(),
        at: entry.at || stamp(),
        actorId: entry.actorId || null,
        actorTag: entry.actorTag || null,
        guildId: entry.guildId || null,
        action: entry.action || 'unknown',
        botId: entry.botId || null,
        nodeId: entry.nodeId || null,
        outcome: entry.outcome || 'unknown',
        code: entry.code || null,
        detail: clone(entry.detail || null),
      };
      audit.push(row);
      return clone(row);
    },

    async listAudit({ botId = null, limit = 25 } = {}) {
      return audit
        .filter((entry) => !botId || entry.botId === String(botId))
        .sort((left, right) => new Date(right.at) - new Date(left.at))
        .slice(0, limit)
        .map(clone);
    },

    async createConfirmation(record) {
      const row = {
        jti: record.jti || randomUUID(),
        actorId: String(record.actorId),
        guildId: String(record.guildId),
        action: record.action || 'restart',
        botId: record.botId || null,
        nodeId: record.nodeId || null,
        reason: record.reason || null,
        expiresAt: record.expiresAt,
        createdAt: stamp(),
      };
      confirmations.set(row.jti, row);
      return clone(row);
    },

    async peekConfirmation(jti) {
      return clone(confirmations.get(String(jti)) || null);
    },

    /** One-time consumption. Expired rows are removed rather than left to rot. */
    async consumeConfirmation(jti, { actorId, guildId, now = Date.now() } = {}) {
      const row = confirmations.get(String(jti));
      if (!row) return { ok: false, reason: 'unknown_confirmation', record: null };
      if (new Date(row.expiresAt).getTime() <= Number(now)) {
        confirmations.delete(row.jti);
        return { ok: false, reason: 'expired_confirmation', record: null };
      }
      if (String(row.actorId) !== String(actorId)) return { ok: false, reason: 'wrong_actor', record: null };
      if (String(row.guildId) !== String(guildId)) return { ok: false, reason: 'wrong_guild', record: null };
      confirmations.delete(row.jti);
      return { ok: true, reason: null, record: clone(row) };
    },

    async close() {},
  };

  return store;
}
