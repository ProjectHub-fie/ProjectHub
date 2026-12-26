/**
 * The restart algorithm.
 *
 * The order is the contract, not an implementation detail:
 *
 *   validate ids → authorize → reject a duplicate → inspect health →
 *   graceful restart only if the node is reachable → external restart only
 *   through a hosting adapter → wait for recovery → verify identity →
 *   report → audit.
 *
 * The rule that shapes every failure path is that a stopped node cannot receive
 * an HTTP request. If the health probe says nothing is listening, the manager
 * either uses an adapter that can start the hosting container, or it reports
 * that external restart is unavailable. It never POSTs to a dead process and
 * calls the resulting connection error a restart.
 */
import { randomUUID } from 'node:crypto';
import { authorizeCommand } from './authz.js';
import { canUseGracefulRestart, combineHealthSignals, readHealthMetrics, NODE_STATE, NODE_STATE_LABELS, FAILURE_LAYER } from './health.js';
import { nodeReadiness } from './registry-logic.js';
import { DuplicateOperationError } from './store-memory.js';

export const DEFAULT_RECOVERY_TIMEOUT_MS = 180000;
export const DEFAULT_RECOVERY_POLL_MS = 5000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 5000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

function failure(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/** How long the node must still wait before another restart is allowed. */
export function cooldownRemaining(lastOperation, cooldownSeconds, now = Date.now()) {
  const seconds = Number(cooldownSeconds);
  if (!lastOperation?.finishedAt || !Number.isFinite(seconds) || seconds <= 0) return 0;
  const finished = new Date(lastOperation.finishedAt).getTime();
  if (!Number.isFinite(finished)) return 0;
  return Math.max(0, Math.round(seconds * 1000 - (Number(now) - finished)));
}

/**
 * One health observation, combining the adapter's container view with the
 * node's HTTP health endpoint. The status is persisted so `/status` can show the
 * last successful check and an uptime without probing again.
 */
export async function probeNode({ bot, node, adapters, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl, now = Date.now }) {
  const adapter = adapters.get(node.adapter || bot.managementAdapter);
  if (!adapter) {
    return {
      state: NODE_STATE.UNKNOWN,
      layer: FAILURE_LAYER.UNVERIFIED,
      reachable: false,
      identityVerified: false,
      identityState: 'unconfigured',
      detail: 'unknown_adapter',
      container: null,
      adapter: node.adapter || bot.managementAdapter || null,
      status: {
        botId: bot.botId,
        nodeId: node.nodeId,
        state: NODE_STATE.UNKNOWN,
        layer: FAILURE_LAYER.UNVERIFIED,
        detail: 'unknown_adapter',
        identityVerified: false,
        identityState: 'unconfigured',
        checkedAt: new Date(Number(now())).toISOString(),
      },
    };
  }

  let container = null;
  let probe = { configured: false };
  try {
    container = await adapter.getStatus(node, { timeoutMs });
  } catch {
    container = { state: 'unknown', detail: 'container_status_failed' };
  }
  try {
    probe = await adapter.getHealth(node, { timeoutMs, fetchImpl });
  } catch {
    probe = { configured: true, error: { name: 'Error', code: 'HEALTH_PROBE_FAILED' } };
  }

  const combined = combineHealthSignals({
    probe,
    container,
    expectedApplicationId: node.config?.expectedApplicationId || null,
    expectedBotId: node.config?.expectedBotId || null,
  });

  // `metrics` is a curated subset of the health body's optional statistics
  // (never the body itself — it is an operator-supplied endpoint and may hold
  // anything), plus the round-trip latency of the probe for `/bot ping`.
  const metrics = readHealthMetrics(probe.body);

  return {
    ...combined,
    adapter: adapter.id,
    probe: { elapsedMs: probe.elapsedMs ?? null, configured: probe.configured },
    metrics,
    status: {
      botId: bot.botId,
      nodeId: node.nodeId,
      state: combined.state,
      layer: combined.layer,
      detail: combined.detail,
      identityVerified: Boolean(combined.identityVerified),
      identityState: combined.identityState || null,
      checkedAt: new Date(Number(now())).toISOString(),
    },
  };
}

async function writeAudit(store, actor, entry) {
  await store
    .recordAudit({
      actorId: actor?.userId || null,
      actorTag: actor?.tag || null,
      guildId: actor?.guildId || null,
      ...entry,
    })
    .catch(() => {});
}

function nodeCooldownSeconds(bot, node, config) {
  const fromNode = node?.config?.cooldownSeconds;
  if (Number.isFinite(Number(fromNode))) return Number(fromNode);
  if (Number.isFinite(Number(bot?.cooldownSeconds))) return Number(bot.cooldownSeconds);
  return Number(config?.defaultCooldownSeconds ?? 0);
}

/**
 * The checks shared by a single restart and a restart-all.
 *
 * Returns the node when valid so the caller does not look it up twice.
 */
async function checkPreconditions({ store, config, bot, nodeId, actor, now, ignoreCooldown = false, command = 'restart' }) {
  const auth = authorizeCommand({
    command,
    guildId: actor?.guildId,
    userId: actor?.userId,
    roleIds: actor?.roleIds || [],
    config,
    bot,
  });
  if (!auth.allowed) return failure('not_authorized', auth.message, { reason: auth.reason, denied: true });

  if (!bot) return failure('invalid_bot', 'That bot is not registered.');
  if (bot.enabled === false) return failure('bot_disabled', `${bot.botId} is disabled in the registry.`);

  const node = (bot.nodes || []).find((entry) => entry.nodeId === String(nodeId));
  if (!node) {
    return failure('invalid_node', `Node "${nodeId}" is not registered for ${bot.botId}.`, {
      nodes: (bot.nodes || []).map((entry) => entry.nodeId),
    });
  }

  const active = await store.findActiveOperationsForBot(bot.botId);
  if (active.length) {
    return failure('operation_in_progress', `A ${active[0].action} operation is already running for ${bot.botId}.`, {
      operation: active[0],
    });
  }

  if (!ignoreCooldown) {
    const last = await store.lastCompletedOperation(bot.botId, node.nodeId);
    const remaining = cooldownRemaining(last, nodeCooldownSeconds(bot, node, config), now);
    if (remaining > 0) {
      return failure('cooldown', `${bot.botId}/${node.nodeId} was restarted recently; retry in ${Math.ceil(remaining / 1000)}s.`, {
        retryAfterMs: remaining,
      });
    }
  }

  return { ok: true, node, readiness: nodeReadiness(node, bot) };
}

async function callAdapter(adapter, node, operation, context) {
  const fn = operation === 'start' ? adapter.start : operation === 'stop' ? adapter.stop : adapter.restart;
  if (typeof fn !== 'function') return { ok: false, reason: `${operation}_not_supported` };
  try {
    return await fn.call(adapter, node, { ...context, mode: operation });
  } catch {
    return { ok: false, reason: `${operation}_failed` };
  }
}

async function abortOperation({ store, actor, operation, bot, node, code, message, reason, state, layer, adapterId, capabilityUnavailable = false }) {
  await store.completeOperation(operation.id, {
    state: 'failed',
    code,
    mechanism: null,
    result: { reason, adapter: adapterId, before: state, layer },
  });
  await writeAudit(store, actor, {
    action: operation.action,
    botId: bot.botId,
    nodeId: node.nodeId,
    outcome: 'failed',
    code,
    detail: { adapter: adapterId, reason, before: state, layer },
  });
  return failure(code, message, {
    botId: bot.botId,
    nodeId: node.nodeId,
    operationId: operation.id,
    mechanism: null,
    adapter: adapterId,
    reason,
    state,
    failureLayer: layer,
    capabilityUnavailable,
  });
}

async function finishSucceeded({ store, actor, operation, bot, node, code, message, mechanism, startedAt, attempts, last, now }) {
  const durationMs = Number(now()) - Number(startedAt);
  await store.completeOperation(operation.id, {
    state: 'succeeded',
    code,
    mechanism,
    result: {
      botId: bot.botId,
      nodeId: node.nodeId,
      operationId: operation.id,
      mechanism,
      state: last?.state || null,
      attempts,
      durationMs,
      identityVerified: Boolean(last?.identityVerified),
      identityState: last?.identityState || null,
    },
  });
  await writeAudit(store, actor, {
    action: operation.action,
    botId: bot.botId,
    nodeId: node.nodeId,
    outcome: 'succeeded',
    code,
    detail: { mechanism, attempts, durationMs, state: last?.state || null },
  });
  return { ok: true, code, message, botId: bot.botId, nodeId: node.nodeId, operationId: operation.id, mechanism, durationMs };
}

/**
 * Runs one operation on one node and waits for it to come back.
 *
 * `operation` is already persisted by the caller, so the duplicate lock exists
 * before the first network call. The operation is marked running here, which
 * makes a crash between "locked" and "finished" visible as a stuck operation
 * rather than a silent success.
 *
 * The mechanism is decided by `action`:
 *   - `restart`: graceful-first when the node answers, external restart when
 *     the adapter supports it and the node is stopped;
 *   - `start`: no-op when the node is already online; otherwise the adapter's
 *     external `start` (an offline node cannot receive an HTTP request);
 *   - `reset`: an explicit adapter `stop` then `start`, preserving the
 *     container, its environment, volumes and config — never a delete.
 */
async function executeNodeOperation({
  store,
  adapters,
  config,
  bot,
  node,
  operation,
  actor,
  reason,
  now,
  sleep,
  healthTimeoutMs,
  recoveryTimeoutMs,
  recoveryPollMs,
  fetchImpl,
  action = 'restart',
}) {
  const startedAt = Number(now());
  await store.markOperationRunning(operation.id);

  const before = await probeNode({ bot, node, adapters, timeoutMs: healthTimeoutMs, fetchImpl, now });
  await store.saveNodeStatus(before.status);

  const adapter = adapters.get(node.adapter || bot.managementAdapter);
  if (!adapter) {
    return abortOperation({
      store, actor, operation, bot, node,
      code: 'unknown_adapter',
      message: `No adapter is registered for ${node.adapter || bot.managementAdapter}.`,
      reason: 'unknown_adapter', state: before.state, layer: FAILURE_LAYER.UNVERIFIED, adapterId: null,
    });
  }

  const context = {
    operationId: operation.id,
    actor,
    reason,
    timeoutMs: healthTimeoutMs,
    fetchImpl,
  };

  let attempt = null;
  let mechanism = null;
  let failedReason = null;
  let abortCode = null;
  let abortMessage = null;

  if (action === 'start') {
    if (before.state === NODE_STATE.ONLINE) {
      return finishSucceeded({
        store, actor, operation, bot, node,
        code: 'already_running',
        message: `${bot.botId}/${node.nodeId} is already online; no additional instance was started.`,
        mechanism: null, startedAt, attempts: 0, last: before, now,
      });
    }
    if (!adapter.supportsExternalStart) {
      abortCode = 'start_unsupported';
      abortMessage = `Starting ${bot.botId}/${node.nodeId} is not supported through adapter ${adapter.id}.`;
      failedReason = adapter.capabilityReason || 'no_external_start';
    } else {
      attempt = await callAdapter(adapter, node, 'start', context);
      if (attempt?.ok) mechanism = 'start';
      else {
        abortCode = 'start_failed';
        abortMessage = `The start request for ${bot.botId}/${node.nodeId} failed (${attempt?.reason || 'unknown_reason'}).`;
        failedReason = attempt?.reason || 'start_failed';
      }
    }
  } else if (action === 'reset') {
    if (!adapter.supportsReset) {
      abortCode = 'reset_unsupported';
      abortMessage = `Resetting ${bot.botId}/${node.nodeId} is not supported through adapter ${adapter.id}.`;
      failedReason = adapter.capabilityReason || 'no_reset_support';
    } else {
      const stopped = await callAdapter(adapter, node, 'stop', context);
      if (!stopped?.ok) {
        abortCode = 'stop_failed';
        abortMessage = `The reset of ${bot.botId}/${node.nodeId} failed while stopping the node (${stopped?.reason || 'unknown_reason'}).`;
        failedReason = stopped?.reason || 'container_stop_failed';
      } else {
        await store.saveNodeStatus({
          ...before.status,
          state: NODE_STATE.RESTARTING,
          layer: FAILURE_LAYER.CONTAINER,
          detail: 'container_stopping',
          checkedAt: new Date(Number(now())).toISOString(),
        });
        attempt = await callAdapter(adapter, node, 'start', context);
        if (attempt?.ok) mechanism = 'reset';
        else {
          abortCode = 'start_failed';
          abortMessage = `The reset of ${bot.botId}/${node.nodeId} stopped the node but the restart failed (${attempt?.reason || 'unknown_reason'}).`;
          failedReason = attempt?.reason || 'container_start_failed';
        }
      }
    }
  } else {
    // Graceful first, and only when the node actually answered. `canUseGracefulRestart`
    // is what keeps a stopped node from being sent an HTTP request.
    if (adapter.supportsGracefulRestart && canUseGracefulRestart(before)) {
      attempt = await callAdapter(adapter, node, 'graceful', context);
      if (attempt?.ok) mechanism = 'graceful';
    }
    if (!mechanism && adapter.supportsExternalRestart) {
      attempt = await callAdapter(adapter, node, 'external', context);
      if (attempt?.ok) mechanism = 'external';
    }
    if (!mechanism) {
      const noCapability = !adapter.supportsExternalRestart && !adapter.supportsGracefulRestart;
      const stoppedWithoutExternal = !before.reachable && !adapter.supportsExternalRestart;
      const unsupported = noCapability || stoppedWithoutExternal;
      abortCode = unsupported ? 'external_restart_unavailable' : 'restart_failed';
      failedReason = stoppedWithoutExternal
        ? 'node_unreachable_and_no_external_restart'
        : adapter.capabilityReason || attempt?.reason || 'restart_not_supported';
      abortMessage = noCapability
        ? `External restart is unavailable for ${bot.botId}/${node.nodeId} through adapter ${adapter.id} (${failedReason}).`
        : stoppedWithoutExternal
          ? `${bot.botId}/${node.nodeId} is ${NODE_STATE_LABELS[before.state] || before.state} and adapter ${adapter.id} can only restart a reachable process; no external restart mechanism is configured.`
          : `The restart request for ${bot.botId}/${node.nodeId} failed (${attempt?.reason || 'unknown_reason'}).`;
    }
  }

  if (!mechanism) {
    return abortOperation({
      store, actor, operation, bot, node,
      code: abortCode,
      message: abortMessage,
      reason: failedReason,
      state: before.state,
      layer: before.layer,
      adapterId: adapter.id,
      capabilityUnavailable: ['start_unsupported', 'reset_unsupported', 'external_restart_unavailable', 'manual_restart_required'].includes(abortCode),
    });
  }

  const deadline = Number(now()) + Number(recoveryTimeoutMs || DEFAULT_RECOVERY_TIMEOUT_MS);
  let attempts = 0;
  let last = before;

  while (Number(now()) < deadline) {
    await sleep(Math.min(Number(recoveryPollMs || DEFAULT_RECOVERY_POLL_MS), Math.max(0, deadline - Number(now()))));
    attempts += 1;
    last = await probeNode({ bot, node, adapters, timeoutMs: healthTimeoutMs, fetchImpl, now });
    await store.saveNodeStatus(last.status);
    if (last.state === NODE_STATE.ONLINE) break;
  }

  const durationMs = Number(now()) - startedAt;
  const recovered = last.state === NODE_STATE.ONLINE;
  const identityMismatch = last.state === NODE_STATE.DEGRADED && last.layer === FAILURE_LAYER.IDENTITY;
  const code = recovered ? (action === 'start' ? 'started' : action === 'reset' ? 'reset' : 'restarted') : identityMismatch ? 'identity_mismatch' : 'recovery_timeout';
  const result = {
    botId: bot.botId,
    nodeId: node.nodeId,
    operationId: operation.id,
    mechanism,
    state: last.state,
    failureLayer: last.layer,
    attempts,
    durationMs,
    identityVerified: Boolean(last.identityVerified),
    identityState: last.identityState || null,
    detail: last.detail || null,
  };

  const verb = action === 'start' ? 'started' : action === 'reset' ? 'reset' : 'restarted';
  let message;
  if (recovered && last.identityVerified) {
    message = `${bot.botId}/${node.nodeId} ${verb} via ${mechanism} and is online as the expected bot (${attempts} check${attempts === 1 ? '' : 's'}).`;
  } else if (recovered) {
    message = `${bot.botId}/${node.nodeId} ${verb} via ${mechanism} and is online, but its identity could not be verified. Configure expectedApplicationId to make this check meaningful.`;
  } else if (identityMismatch) {
    message = `${bot.botId}/${node.nodeId} came back, but the health endpoint reports a different bot identity.`;
  } else {
    message = `${bot.botId}/${node.nodeId} did not recover within ${Math.round(durationMs / 1000)}s (last state: ${NODE_STATE_LABELS[last.state] || last.state}).`;
  }

  await store.completeOperation(operation.id, {
    state: recovered ? 'succeeded' : 'failed',
    code,
    mechanism,
    result,
  });
  await writeAudit(store, actor, {
    action: operation.action,
    botId: bot.botId,
    nodeId: node.nodeId,
    outcome: recovered ? 'succeeded' : 'failed',
    code,
    detail: { mechanism, attempts, durationMs, state: last.state, layer: last.layer, identityState: last.identityState },
  });

  return { ok: recovered, code, message, ...result };
}

/**
 * A read-only precondition check, used before the confirmation prompt.
 *
 * Prompting for confirmation on a request that is already unauthorized, cooling
 * down or blocked by another operation would be theatre. This runs the same
 * checks as the operation itself and creates nothing.
 */
export async function previewOperation({
  store,
  config,
  bot,
  nodeId,
  actor = {},
  now = Date.now,
  action = 'restart',
}) {
  if (!bot) {
    const auth = authorizeCommand({
      command: action,
      guildId: actor?.guildId,
      userId: actor?.userId,
      roleIds: actor?.roleIds || [],
      config,
      bot: null,
    });
    if (!auth.allowed) return failure('not_authorized', auth.message, { reason: auth.reason, denied: true });
    return failure('invalid_bot', 'That bot is not registered.');
  }

  const pre = await checkPreconditions({ store, config, bot, nodeId, actor, now: Number(now()), command: action });
  return pre.ok ? { ...pre, nodeId: pre.node.nodeId } : pre;
}

/**
 * Runs one operation (`start` | `restart` | `reset`) on a single node.
 *
 * Authorization, duplicate and cooldown checks happen first; the operation row
 * is created before any network call so the lock exists even while probing.
 */
export async function runNodeOperation({
  store,
  adapters,
  config,
  bot,
  nodeId,
  actor = {},
  reason = null,
  now = Date.now,
  sleep = defaultSleep,
  healthTimeoutMs = config?.healthTimeoutMs,
  recoveryTimeoutMs = config?.recoveryTimeoutMs,
  recoveryPollMs = config?.recoveryPollMs,
  fetchImpl,
  operationId = randomUUID(),
  action = 'restart',
}) {
  const pre = await checkPreconditions({ store, config, bot, nodeId, actor, now: Number(now()), command: action });

  if (!pre.ok) {
    await writeAudit(store, actor, {
      action,
      botId: bot?.botId || null,
      nodeId: nodeId || null,
      outcome: 'denied',
      code: pre.code,
      detail: { reason: pre.reason || null },
    });
    return pre;
  }

  let operation;
  try {
    [operation] = await store.createOperations([
      {
        id: operationId,
        botId: bot.botId,
        nodeId: pre.node.nodeId,
        scope: 'node',
        action,
        state: 'pending',
        requestedBy: actor.userId || null,
        requestedByTag: actor.tag || null,
        guildId: actor.guildId || null,
        reason: reason ? String(reason).slice(0, 500) : null,
      },
    ]);
  } catch (error) {
    if (error instanceof DuplicateOperationError) {
      await writeAudit(store, actor, {
        action,
        botId: bot.botId,
        nodeId: pre.node.nodeId,
        outcome: 'denied',
        code: 'operation_in_progress',
        detail: { reason: 'duplicate_operation' },
      });
      return failure('operation_in_progress', `A ${action} operation is already running for ${bot.botId}.`, {
        operation: error.active?.[0] || null,
      });
    }
    throw error;
  }

  try {
    return await executeNodeOperation({
      store,
      adapters,
      config,
      bot,
      node: pre.node,
      operation,
      actor,
      reason,
      now,
      sleep,
      healthTimeoutMs: healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
      recoveryTimeoutMs: recoveryTimeoutMs ?? DEFAULT_RECOVERY_TIMEOUT_MS,
      recoveryPollMs: recoveryPollMs ?? DEFAULT_RECOVERY_POLL_MS,
      fetchImpl,
      action,
    });
  } catch (error) {
    await store.completeOperation(operation.id, { state: 'failed', code: `${action}_failed` }).catch(() => {});
    await writeAudit(store, actor, {
      action,
      botId: bot.botId,
      nodeId: pre.node.nodeId,
      outcome: 'failed',
      code: `${action}_failed`,
      detail: { reason: 'unexpected_error' },
    });
    return failure(`${action}_failed`, `The ${action} of ${bot.botId}/${pre.node.nodeId} failed unexpectedly.`, {
      botId: bot.botId,
      nodeId: pre.node.nodeId,
      operationId: operation.id,
    });
  }
}

/** Single-node restart. */
export function restartNode(options) {
  return runNodeOperation({ ...options, action: 'restart' });
}

/** Start an offline node through its hosting controller. */
export function startNode(options) {
  return runNodeOperation({ ...options, action: 'start' });
}

/** Controlled stop-then-start recovery of one node. */
export function resetNode(options) {
  return runNodeOperation({ ...options, action: 'reset' });
}

/**
 * Sequential restart of every node.
 *
 * One node at a time, and the next node is not started until the previous one
 * has recovered (or failed and the batch is stopped). That is what keeps an
 * active-active bot available: with N nodes there is never more than one node
 * down by choice, so the remaining shards keep serving.
 *
 * A parent operation is the duplicate lock; each node gets its own child row so
 * the audit log and `/status` can point at the node that failed.
 */
export async function restartAllNodes({
  store,
  adapters,
  config,
  bot,
  actor = {},
  reason = null,
  now = Date.now,
  sleep = defaultSleep,
  healthTimeoutMs = config?.healthTimeoutMs,
  recoveryTimeoutMs = config?.recoveryTimeoutMs,
  recoveryPollMs = config?.recoveryPollMs,
  fetchImpl,
  stopOnFailure = true,
  batchId = randomUUID(),
}) {
  const auth = authorizeCommand({
    command: 'restart',
    guildId: actor?.guildId,
    userId: actor?.userId,
    roleIds: actor?.roleIds || [],
    config,
    bot,
  });
  if (!auth.allowed) {
    await writeAudit(store, actor, {
      action: 'restart-all',
      botId: bot?.botId || null,
      nodeId: null,
      outcome: 'denied',
      code: 'not_authorized',
      detail: { reason: auth.reason },
    });
    return failure('not_authorized', auth.message, { reason: auth.reason, denied: true });
  }
  if (!bot) return failure('invalid_bot', 'That bot is not registered.');
  if (bot.enabled === false) return failure('bot_disabled', `${bot.botId} is disabled in the registry.`);
  if (!(bot.nodes || []).length) return failure('invalid_node', `${bot.botId} has no registered nodes.`);

  const active = await store.findActiveOperationsForBot(bot.botId);
  if (active.length) {
    return failure('operation_in_progress', `A ${active[0].action} operation is already running for ${bot.botId}.`, {
      operation: active[0],
    });
  }

  for (const node of bot.nodes) {
    const last = await store.lastCompletedOperation(bot.botId, node.nodeId);
    const remaining = cooldownRemaining(last, nodeCooldownSeconds(bot, node, config), Number(now()));
    if (remaining > 0) {
      return failure('cooldown', `${bot.botId}/${node.nodeId} was restarted recently; retry in ${Math.ceil(remaining / 1000)}s.`, {
        retryAfterMs: remaining,
        nodeId: node.nodeId,
      });
    }
  }

  const children = bot.nodes.map((node) => ({
    id: randomUUID(),
    botId: bot.botId,
    nodeId: node.nodeId,
    scope: 'child',
    action: 'restart',
    state: 'pending',
    requestedBy: actor.userId || null,
    requestedByTag: actor.tag || null,
    guildId: actor.guildId || null,
    reason: reason ? String(reason).slice(0, 500) : null,
  }));
  const parent = {
    id: batchId,
    botId: bot.botId,
    nodeId: null,
    scope: 'all',
    action: 'restart-all',
    state: 'pending',
    requestedBy: actor.userId || null,
    requestedByTag: actor.tag || null,
    guildId: actor.guildId || null,
    reason: reason ? String(reason).slice(0, 500) : null,
  };

  let created;
  try {
    created = await store.createOperations([parent, ...children]);
  } catch (error) {
    if (error instanceof DuplicateOperationError) {
      return failure('operation_in_progress', `A restart is already running for ${bot.botId}.`, {
        operation: error.active?.[0] || null,
      });
    }
    throw error;
  }

  const createdParent = created.find((operation) => operation.id === batchId) || parent;
  const createdChildren = children.map((child) => created.find((operation) => operation.id === child.id) || child);

  await store.markOperationRunning(createdParent.id);

  const results = [];
  for (const child of createdChildren) {
    const node = bot.nodes.find((entry) => entry.nodeId === child.nodeId);
    let outcome;
    try {
      outcome = await executeNodeOperation({
        store,
        adapters,
        config,
        bot,
        node,
        operation: child,
        actor,
        reason,
        now,
        sleep,
        healthTimeoutMs: healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
        recoveryTimeoutMs: recoveryTimeoutMs ?? DEFAULT_RECOVERY_TIMEOUT_MS,
        recoveryPollMs: recoveryPollMs ?? DEFAULT_RECOVERY_POLL_MS,
        fetchImpl,
      });
    } catch {
      await store.completeOperation(child.id, { state: 'failed', code: 'restart_failed' }).catch(() => {});
      outcome = failure('restart_failed', `${bot.botId}/${child.nodeId} failed unexpectedly.`, {
        botId: bot.botId,
        nodeId: child.nodeId,
        operationId: child.id,
      });
    }
    results.push(outcome);
    if (!outcome.ok && stopOnFailure) break;
  }

  // A stopped batch must not leave its remaining children `pending` forever:
  // they were never attempted, and the audit/status surfaces should say so.
  const attempted = new Set(results.map((result) => result.operationId));
  for (const child of createdChildren) {
    if (attempted.has(child.id)) continue;
    await store.completeOperation(child.id, {
      state: 'failed',
      code: 'not_attempted',
      result: { reason: 'restart_all_stopped' },
    });
  }

  const allAttempted = results.length === createdChildren.length;
  const ok = allAttempted && results.every((result) => result.ok);
  const failed = results.find((result) => !result.ok);
  const code = ok ? 'restarted' : !allAttempted ? 'restart_all_stopped' : failed?.code || 'restart_failed';
  const message = ok
    ? `${bot.botId}: restarted ${results.length} node${results.length === 1 ? '' : 's'} sequentially, each verified online before the next.`
    : `${bot.botId}: restart-all stopped after ${results.length} of ${createdChildren.length} node(s)${failed?.nodeId ? ` (${failed.nodeId}: ${failed.code})` : ''}.`;

  await store.completeOperation(createdParent.id, {
    state: ok ? 'succeeded' : 'failed',
    code,
    mechanism: 'sequence',
    result: {
      nodes: results.map((result) => ({
        nodeId: result.nodeId,
        ok: result.ok,
        code: result.code,
        mechanism: result.mechanism || null,
        state: result.state || null,
        identityVerified: Boolean(result.identityVerified),
      })),
      stopOnFailure,
    },
  });
  await writeAudit(store, actor, {
    action: 'restart-all',
    botId: bot.botId,
    nodeId: null,
    outcome: ok ? 'succeeded' : 'failed',
    code,
    detail: {
      batchId: createdParent.id,
      nodes: results.map((result) => ({ nodeId: result.nodeId, code: result.code, state: result.state || null })),
    },
  });

  return {
    ok,
    code,
    message,
    botId: bot.botId,
    batchId: createdParent.id,
    nodeResults: results,
    mechanism: 'sequence',
    stopOnFailure,
  };
}

/** Every node's current state for `/status`, with persisted uptime fields. */
export async function inspectBot({ store, adapters, bot, now = Date.now, healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl }) {
  const results = [];
  for (const node of bot.nodes || []) {
    const probe = await probeNode({ bot, node, adapters, timeoutMs: healthTimeoutMs, fetchImpl, now });
    const saved = await store.saveNodeStatus(probe.status);
    results.push({ nodeId: node.nodeId, adapter: probe.adapter, ...probe, saved });
  }
  return {
    botId: bot.botId,
    nodes: results,
    states: results.map((result) => result.status),
  };
}

export { executeNodeOperation };
