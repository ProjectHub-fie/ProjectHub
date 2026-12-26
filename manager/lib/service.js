/**
 * The manager service: registry writes, status reads, statistics, and
 * confirmation-gated operations, assembled from the store and the adapter
 * registry.
 *
 * The interaction handler is deliberately thin. It parses options and renders
 * embeds; every rule about who may act, what may be started/restarted/reset and
 * what gets audited lives here or in the controller, so the CLI registration
 * script and the tests use the same code path as Discord.
 */
import { randomUUID } from 'node:crypto';
import { authorizeCommand, visibleBots } from './authz.js';
import { inspectBot, previewOperation, restartAllNodes, restartNode, startNode, resetNode } from './controller.js';
import { createDbDiagnostics } from './db-service.js';
import { computeUptime, describeStates, dockerStatsToMetrics } from './health.js';
import { normalizeBotId, normalizeNodeId, nodeReadiness, publicBotView, validateBotRecord } from './registry-logic.js';

function failure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function registrationAuthorization(actor, config) {
  if (actor?.system) return { allowed: true };
  return authorizeCommand({
    command: 'register',
    guildId: actor?.guildId,
    userId: actor?.userId,
    roleIds: actor?.roleIds || [],
    config,
  });
}

function mergeNodeInputs(existing, inputNodes) {
  if (!Array.isArray(inputNodes)) {
    return (existing?.nodes || []).map((node, index) => ({
      nodeId: node.nodeId,
      adapter: node.adapter,
      config: node.config,
      credentials: node.credentials,
      position: node.position ?? index,
    }));
  }

  return inputNodes.map((node, index) => {
    const nodeId = normalizeNodeId(node?.nodeId ?? node?.node_id ?? node?.id);
    const prior = (existing?.nodes || []).find((entry) => entry.nodeId === nodeId);
    return {
      ...node,
      nodeId,
      adapter: node?.adapter ?? prior?.adapter ?? null,
      config: { ...(prior?.config || {}), ...(node?.config || {}) },
      // Credentials are merged rather than replaced: an update that only
      // changes a URL must not silently drop the signing secret.
      credentials: { ...(prior?.credentials || {}), ...(node?.credentials || {}) },
      position: node?.position ?? prior?.position ?? index,
    };
  });
}

function mergeRegistration(existing, input) {
  // Undefined means "not supplied": a registration that only changes the
  // authorized roles must not blank the name, provider or node list.
  const supplied = Object.fromEntries(Object.entries(input || {}).filter(([, value]) => value !== undefined));
  return {
    ...(existing || {}),
    ...supplied,
    botId: normalizeBotId(supplied.botId ?? existing?.botId),
    nodes: mergeNodeInputs(existing, supplied.nodes),
  };
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(Number(limit) || 1, items.length || 1)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function createManagerService({
  store,
  adapters,
  config,
  clock = () => Date.now(),
  sleep,
  fetchImpl,
  newId = () => randomUUID(),
  openSql = null,
  dbEnv = process.env,
  dbFetchImpl = fetch,
}) {
  const now = () => Number(clock());
  const dbDiagnostics = createDbDiagnostics({ store, config, env: dbEnv, fetchImpl: dbFetchImpl, openSql });

  async function audit(actor, entry) {
    await store
      .recordAudit({
        actorId: actor?.userId || null,
        actorTag: actor?.tag || (actor?.system ? 'cli' : null),
        guildId: actor?.guildId || null,
        ...entry,
      })
      .catch(() => {});
  }

  const service = {
    adapters,
    config,
    store,

    listBots() {
      return store.listBots();
    },

    getBot(botId) {
      return store.getBot(normalizeBotId(botId));
    },

    /** The bots the actor may see, stripped of credentials and URLs. */
    async listBotsForActor(actor) {
      const bots = await store.listBots();
      return visibleBots(bots, actor, config).map((bot) => publicBotView(bot));
    },

    async registerBot(input, actor = {}, { auditAction = 'register' } = {}) {
      const auth = registrationAuthorization(actor, config);
      if (!auth.allowed) {
        await audit(actor, { action: auditAction, botId: normalizeBotId(input?.botId ?? input?.bot_id ?? input?.id) || null, outcome: 'denied', code: auth.reason });
        return failure('not_authorized', auth.message, { reason: auth.reason, denied: true });
      }

      // Registry files are snake_case and the Discord handler is camelCase; both
      // reach this one path, so normalise the id before looking up the existing row.
      const requestedBotId = normalizeBotId(input?.botId ?? input?.bot_id ?? input?.id);
      const existing = requestedBotId ? await store.getBot(requestedBotId) : null;
      const merged = mergeRegistration(existing, { ...(input || {}), botId: requestedBotId || undefined });
      if (merged.cooldownSeconds == null) {
        merged.cooldownSeconds = config.defaultCooldownSeconds ?? 60;
      }
      const validation = validateBotRecord(merged, { adapterIds: adapters.ids });
      if (!validation.ok) {
        return failure('invalid_registration', 'The registration is not valid.', { errors: validation.errors });
      }

      const saved = await store.upsertBot(validation.value);
      await audit(actor, {
        action: auditAction,
        botId: saved.botId,
        outcome: 'succeeded',
        code: existing ? 'updated' : 'created',
        detail: {
          created: !existing,
          provider: saved.hostingProvider,
          adapter: saved.managementAdapter,
          nodes: saved.nodes.map((node) => node.nodeId),
        },
      });

      // `saved` holds decrypted credentials; only its public view leaves this
      // function, so no caller can accidentally render or log the record.
      return { ok: true, created: !existing, bot: publicBotView(saved) };
    },

    async unregisterBot(botId, actor = {}) {
      const bot = await store.getBot(normalizeBotId(botId));
      const auth = actor?.system
        ? { allowed: true }
        : authorizeCommand({
            command: 'unregister',
            guildId: actor?.guildId,
            userId: actor?.userId,
            roleIds: actor?.roleIds || [],
            config,
            bot,
          });
      if (!auth.allowed) {
        await audit(actor, { action: 'unregister', botId: normalizeBotId(botId), outcome: 'denied', code: auth.reason });
        return failure('not_authorized', auth.message, { reason: auth.reason, denied: true });
      }
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');

      const active = await store.findActiveOperationsForBot(bot.botId);
      if (active.length) {
        await audit(actor, {
          action: 'unregister',
          botId: bot.botId,
          outcome: 'denied',
          code: 'operation_in_progress',
          detail: { reason: 'active_operation' },
        });
        return failure('operation_in_progress', `${bot.botId} has an operation in progress; wait for it to finish.`);
      }

      const removed = await store.removeBot(bot.botId);
      await audit(actor, {
        action: 'unregister',
        botId: bot.botId,
        outcome: removed ? 'succeeded' : 'failed',
        code: removed ? 'removed' : 'missing',
        detail: { nodes: bot.nodes.map((node) => node.nodeId) },
      });
      return { ok: removed, code: removed ? 'removed' : 'missing', bot: publicBotView(bot) };
    },

    /** One bot, every node, probed now. Persists the observation. */
    async statusBot(botId) {
      const bot = await store.getBot(normalizeBotId(botId));
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');
      const inspection = await inspectBot({
        store,
        adapters,
        bot,
        now,
        healthTimeoutMs: config.healthTimeoutMs,
        fetchImpl,
      });
      const at = now();
      return {
        ok: true,
        bot: publicBotView(bot),
        summary: describeStates(inspection.states),
        nodes: inspection.nodes.map((node) => ({
          nodeId: node.nodeId,
          adapter: node.adapter,
          state: node.state,
          layer: node.layer,
          detail: node.detail,
          identityVerified: node.identityVerified,
          identityState: node.identityState,
          containerState: node.container?.state || null,
          checkedAt: node.saved?.checkedAt || node.status.checkedAt,
          lastOnlineAt: node.saved?.lastOnlineAt || null,
          onlineSince: node.saved?.onlineSince || null,
          uptimeMs: computeUptime({ onlineSince: node.saved?.onlineSince || null, now: at }),
        })),
      };
    },

    /** Every visible bot. Probes run with a small bounded concurrency. */
    async statusAll(actor = {}) {
      const bots = await service.listBotsForActor(actor);
      if (!bots.length) return { ok: true, bots: [], entries: [], summary: 'no bots' };
      const entries = await mapWithConcurrency(bots, config.statusConcurrency, async (bot) => {
        const status = await service.statusBot(bot.botId);
        return { bot, status: status.ok ? status : { ok: false, nodes: [], message: status.message } };
      });
      return {
        ok: true,
        bots,
        entries,
        summary: describeStates(entries.flatMap((entry) => (entry.status.ok ? entry.status.nodes : []))),
      };
    },

    /** `/bot info`: metadata, per-node readiness, configuration, recent operations. */
    async infoBot(botId) {
      const bot = await store.getBot(normalizeBotId(botId));
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');
      const recentOperations = await store.listOperations({ botId: bot.botId, limit: 5 });
      return {
        ok: true,
        bot: publicBotView(bot),
        recentOperations,
        readiness: bot.nodes.map((node) => nodeReadiness(node, bot)),
      };
    },

    /** `/bot stats`: live performance where the adapter can report it, else N/A. */
    async statsBot(botId) {
      const bot = await store.getBot(normalizeBotId(botId));
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');
      const inspection = await inspectBot({
        store,
        adapters,
        bot,
        now,
        healthTimeoutMs: config.healthTimeoutMs,
        fetchImpl,
      });

      const nodes = [];
      for (const node of inspection.nodes) {
        const record = (bot.nodes || []).find((entry) => entry.nodeId === node.nodeId);
        const adapter = node.adapter ? adapters.get(node.adapter) : null;
        let container = null;
        if (node.state === 'online' && adapter?.supportsStats && typeof adapter.getStats === 'function' && record) {
          try {
            const result = await adapter.getStats(record, { timeoutMs: config.healthTimeoutMs });
            if (result.ok && result.stats) container = dockerStatsToMetrics(result.stats);
          } catch {
            container = null;
          }
        }
        nodes.push({
          nodeId: node.nodeId,
          state: node.state,
          layer: node.layer,
          checkedAt: node.saved?.checkedAt || node.status.checkedAt,
          uptimeMs: computeUptime({ onlineSince: node.saved?.onlineSince || null, now: now() }),
          isOnline: node.state === 'online',
          metrics: node.metrics || {},
          container,
          latencyMs: node.probe?.elapsedMs ?? null,
        });
      }
      const recentOperations = await store.listOperations({ botId: bot.botId, limit: 5 });
      return { ok: true, bot: publicBotView(bot), nodes, recentOperations };
    },

    /** `/bot ping`: controller connectivity and latency per node. */
    async pingBot(botId) {
      const bot = await store.getBot(normalizeBotId(botId));
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');
      const inspection = await inspectBot({
        store,
        adapters,
        bot,
        now,
        healthTimeoutMs: config.healthTimeoutMs,
        fetchImpl,
      });
      return {
        ok: true,
        bot: publicBotView(bot),
        nodes: inspection.nodes.map((node) => ({
          nodeId: node.nodeId,
          state: node.state,
          layer: node.layer,
          latencyMs: node.probe?.elapsedMs ?? null,
          controllerConnected: ['online', 'degraded'].includes(node.state),
          gatewayConnected: node.metrics?.gatewayConnected ?? null,
          shards: node.metrics?.shards ?? null,
          guilds: node.metrics?.guilds ?? null,
          checkedAt: node.saved?.checkedAt || node.status.checkedAt,
        })),
      };
    },

    /** `/bot logs`: the tail of each node's runtime logs where an adapter exposes them. */
    async getBotLogs(botId, { limit = 10 } = {}) {
      const bot = await store.getBot(normalizeBotId(botId));
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');
      const perNode = [];
      for (const node of bot.nodes || []) {
        const adapter = adapters.get(node.adapter || bot.managementAdapter);
        if (!adapter?.supportsLogs || typeof adapter.getLogs !== 'function') {
          perNode.push({ nodeId: node.nodeId, ok: false, reason: 'logs_unsupported', lines: [] });
          continue;
        }
        try {
          const result = await adapter.getLogs(node, { limit: Number(limit) || 10, timeoutMs: config.healthTimeoutMs });
          if (!result.ok) {
            perNode.push({ nodeId: node.nodeId, ok: false, reason: result.reason || 'log_read_failed', lines: [] });
          } else {
            perNode.push({ nodeId: node.nodeId, ok: true, lines: (result.lines || []).slice(-Math.max(1, Number(limit) || 10)) });
          }
        } catch {
          perNode.push({ nodeId: node.nodeId, ok: false, reason: 'log_read_failed', lines: [] });
        }
      }
      return { ok: true, bot: publicBotView(bot), nodes: perNode };
    },

    /**
     * Validates an operation and stores a one-time confirmation.
     *
     * Nothing is started/restarted/reset here. The button the interaction
     * handler renders carries only the confirmation id; the bot, node, actor and
     * guild are read back from the database when the button is pressed, so a
     * button cannot be edited into a different target.
     */
    async beginOperation({ action = 'restart', botId, nodeId, reason = null, actor = {} }) {
      const bot = await store.getBot(normalizeBotId(botId));
      const preview = await previewOperation({
        store,
        config,
        bot,
        nodeId: String(nodeId || '').toLowerCase(),
        actor,
        now,
        action,
      });
      if (!preview.ok) {
        await audit(actor, {
          action,
          botId: bot?.botId || normalizeBotId(botId),
          nodeId: String(nodeId || '').toLowerCase() || null,
          outcome: 'denied',
          code: preview.code,
          detail: { reason: preview.reason || null },
        });
        return preview;
      }

      const record = await store.createConfirmation({
        jti: newId(),
        actorId: actor.userId,
        guildId: actor.guildId,
        action,
        botId: bot.botId,
        nodeId: String(nodeId).toLowerCase(),
        reason: reason ? String(reason).slice(0, 500) : null,
        expiresAt: new Date(now() + Number(config.confirmationTtlMs || 120000)).toISOString(),
      });

      return { ok: true, confirmation: record, preview, bot: publicBotView(bot), action };
    },

    /** `/bot restart` confirmation flow begins here. */
    async beginRestart(options) {
      return service.beginOperation({ ...options, action: 'restart' });
    },

    /** `/bot reset` confirmation flow begins here. */
    async beginReset(options) {
      return service.beginOperation({ ...options, action: 'reset' });
    },

    /**
     * Consumes the confirmation and performs the operation.
     *
     * Authorization, duplicate-operation prevention and the cooldown are all
     * checked again inside the controller: the confirmation proves intent, not
     * permission, and a grant may have been revoked while the prompt was open.
     */
    async confirmOperation({ jti, actor = {} }) {
      const consumed = await store.consumeConfirmation(jti, {
        actorId: actor.userId,
        guildId: actor.guildId,
        now: now(),
      });
      if (!consumed.ok) {
        return failure(`confirmation_${consumed.reason}`, 'That confirmation is no longer valid. Run the command again.');
      }

      const record = consumed.record;
      const action = record.action;
      if (!['restart', 'reset'].includes(action)) {
        return failure('confirmation_wrong_action', 'That confirmation is for a different action.');
      }

      const bot = await store.getBot(record.botId);
      if (!bot) return failure('invalid_bot', 'That bot is no longer registered.');

      const common = {
        store,
        adapters,
        config,
        bot,
        actor,
        reason: record.reason,
        now,
        sleep,
        healthTimeoutMs: config.healthTimeoutMs,
        recoveryTimeoutMs: config.recoveryTimeoutMs,
        recoveryPollMs: config.recoveryPollMs,
        fetchImpl,
      };

      if (record.nodeId === 'all') return restartAllNodes(common);
      return action === 'reset' ? resetNode({ ...common, nodeId: record.nodeId }) : restartNode({ ...common, nodeId: record.nodeId });
    },

    /** Compatibility alias for callers that only deal with restarts. */
    async confirmRestart(options) {
      return service.confirmOperation(options);
    },

    async confirmReset(options) {
      return service.confirmOperation(options);
    },

    /** `/bot start` runs immediately — it is not destructive. */
    async startNodeOperation({ botId, nodeId, actor = {}, reason = null }) {
      return startNode({
        store,
        adapters,
        config,
        bot: await store.getBot(normalizeBotId(botId)),
        nodeId: String(nodeId || '').toLowerCase(),
        actor,
        reason,
        now,
        sleep,
        healthTimeoutMs: config.healthTimeoutMs,
        recoveryTimeoutMs: config.recoveryTimeoutMs,
        recoveryPollMs: config.recoveryPollMs,
        fetchImpl,
      });
    },

    /**
     * Creates a one-time confirmation for removing a bot.
     *
     * Unregistering is owner-only and destructive, so it gets the same button
     * treatment as an operation rather than acting on the first slash command.
     */
    async beginUnregister({ botId, actor = {} }) {
      const bot = await store.getBot(normalizeBotId(botId));
      const auth = actor?.system
        ? { allowed: true }
        : authorizeCommand({
            command: 'unregister',
            guildId: actor?.guildId,
            userId: actor?.userId,
            roleIds: actor?.roleIds || [],
            config,
            bot,
          });
      if (!auth.allowed) {
        await audit(actor, { action: 'unregister', botId: normalizeBotId(botId), outcome: 'denied', code: auth.reason });
        return failure('not_authorized', auth.message, { reason: auth.reason, denied: true });
      }
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');
      const active = await store.findActiveOperationsForBot(bot.botId);
      if (active.length) {
        return failure('operation_in_progress', `${bot.botId} has an operation in progress; wait for it to finish before removing it.`);
      }

      const record = await store.createConfirmation({
        jti: newId(),
        actorId: actor.userId,
        guildId: actor.guildId,
        action: 'unregister',
        botId: bot.botId,
        nodeId: null,
        reason: null,
        expiresAt: new Date(now() + Number(config.confirmationTtlMs || 120000)).toISOString(),
      });
      return { ok: true, confirmation: record, bot: publicBotView(bot) };
    },

    async confirmUnregister({ jti, actor = {} }) {
      const consumed = await store.consumeConfirmation(jti, {
        actorId: actor.userId,
        guildId: actor.guildId,
        now: now(),
      });
      if (!consumed.ok) {
        return failure(`confirmation_${consumed.reason}`, 'That confirmation is no longer valid. Run the command again.');
      }
      if (consumed.record.action !== 'unregister') {
        return failure('confirmation_wrong_action', 'That confirmation is for a different action.');
      }
      return service.unregisterBot(consumed.record.botId, actor);
    },

    /** Audit rows for one bot, or for every bot the actor may see. */
    async listAudit({ botId = null, actor = {}, limit = 20 } = {}) {
      const bot = botId ? await store.getBot(normalizeBotId(botId)) : null;
      const auth = actor?.system
        ? { allowed: true }
        : authorizeCommand({
            command: 'audit',
            guildId: actor?.guildId,
            userId: actor?.userId,
            roleIds: actor?.roleIds || [],
            config,
            bot,
          });
      if (!auth.allowed) return failure('not_authorized', auth.message, { reason: auth.reason, denied: true });

      const entries = await store.listAudit({ botId: bot?.botId || null, limit: Math.min(50, Math.max(1, Number(limit) || 20)) });
      return { ok: true, bot: publicBotView(bot), entries };
    },

    capabilities() {
      return adapters.capabilityMatrix();
    },

    /** `/bot db ...` — diagnostics on the bot's registered databases. */
    async dbConsole(botId, kind = 'overview', actor = {}) {
      const bot = await store.getBot(normalizeBotId(botId));
      if (!bot) return failure('invalid_bot', 'That bot is not registered.');

      const resolver = {
        overview: dbDiagnostics.overview,
        stats: dbDiagnostics.stats,
        usage: dbDiagnostics.usage,
        optimize: dbDiagnostics.optimize,
        report: dbDiagnostics.report,
      }[kind];
      if (!resolver) return failure('unsupported', `Unknown database view: ${kind}`);

      // Diagnostics are read-only; the heavier audit-tracing views are recorded
      // so a human can see a report or an optimize run was produced.
      if (kind === 'optimize' || kind === 'report') {
        await audit(actor, { action: `db.${kind}`, botId: bot.botId, outcome: 'ok' });
      }
      return resolver(botId);
    },

    close() {
      return store.close();
    },
  };

  return service;
}