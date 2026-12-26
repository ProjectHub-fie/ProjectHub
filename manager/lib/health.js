/**
 * Node health classification.
 *
 * The manager has to answer two different questions and keep them apart:
 * "is the hosting container running?" and "is the bot process inside it healthy
 * and the expected bot?". Reporting the first as the second is how a dashboard
 * shows a green tile for a process that is crash-looping, so every observed
 * signal is classified into a state *and* a failure layer.
 *
 * Pure module: no I/O, no imports. The tests drive it with plain objects.
 */

export const NODE_STATE = {
  UNKNOWN: 'unknown',
  ONLINE: 'online',
  DEGRADED: 'degraded',
  RESTARTING: 'restarting',
  STOPPED: 'stopped',
  UNREACHABLE: 'unreachable',
};

export const FAILURE_LAYER = {
  NONE: 'none',
  PROCESS: 'process',
  CONTAINER: 'container',
  NETWORK: 'network',
  IDENTITY: 'identity',
  CREDENTIALS: 'credentials',
  UNVERIFIED: 'unverified',
};

export const NODE_STATE_LABELS = {
  online: 'Online',
  degraded: 'Degraded',
  restarting: 'Restarting',
  stopped: 'Stopped',
  unreachable: 'Unreachable',
  unknown: 'Unknown',
};

/** The states an operator should be alerted about after a recovery window. */
export function isFailureState(state) {
  return state === NODE_STATE.STOPPED || state === NODE_STATE.UNREACHABLE || state === NODE_STATE.DEGRADED;
}

const CONNECTION_REFUSED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'ECONNRESET']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'ABORT_ERR']);

function readIdentity(body) {
  if (!body || typeof body !== 'object') return null;
  const applicationId = body.applicationId ?? body.application_id ?? body.clientId ?? body.client_id ?? null;
  const botId = body.botId ?? body.bot_id ?? null;
  if (!applicationId && !botId) return null;
  return { applicationId: applicationId == null ? null : String(applicationId), botId: botId == null ? null : String(botId) };
}

/**
 * Compares the identity a node reports with the identity the registry expects.
 *
 * `unconfigured` is not a pass: it means the registry has nothing to compare
 * against, so the caller must not claim identity verification.
 */
export function verifyIdentity(reported, { expectedApplicationId = null, expectedBotId = null } = {}) {
  if (!expectedApplicationId && !expectedBotId) return 'unconfigured';
  if (!reported) return 'missing';
  if (expectedApplicationId && reported.applicationId !== String(expectedApplicationId)) return 'mismatch';
  if (expectedBotId && reported.botId !== String(expectedBotId)) return 'mismatch';
  return 'match';
}

/**
 * Classifies one HTTP health probe.
 *
 * A refused connection from an HTTP probe does not by itself prove the bot
 * process is down — it proves nothing is listening on that port. The caller
 * combines this with the container state through `combineHealthSignals`, which
 * is what turns it into "the process inside a running container is dead" or
 * "the node itself is unreachable".
 */
export function classifyProbe(probe = {}, expected = {}) {
  if (!probe || probe.configured === false) {
    return {
      state: NODE_STATE.UNKNOWN,
      layer: FAILURE_LAYER.UNVERIFIED,
      reachable: false,
      identityVerified: false,
      identityState: 'unconfigured',
      detail: 'no_health_endpoint',
      status: null,
      identity: null,
    };
  }

  if (probe.error) {
    const code = probe.error.code || probe.error.name || 'error';
    const timeout = TIMEOUT_CODES.has(code) || probe.error.timeout === true || probe.error.name === 'AbortError';
    return {
      state: timeout ? NODE_STATE.UNREACHABLE : NODE_STATE.STOPPED,
      layer: FAILURE_LAYER.NETWORK,
      reachable: false,
      identityVerified: false,
      identityState: 'unknown',
      detail: timeout ? 'health_probe_timeout' : `health_probe_failed:${code}`,
      status: null,
      identity: null,
    };
  }

  if (probe.status === 401 || probe.status === 403) {
    return {
      state: NODE_STATE.DEGRADED,
      layer: FAILURE_LAYER.CREDENTIALS,
      reachable: true,
      identityVerified: false,
      identityState: 'unknown',
      detail: 'health_endpoint_rejected_credentials',
      status: probe.status,
      identity: null,
    };
  }

  if (typeof probe.status === 'number' && probe.status >= 400) {
    return {
      state: NODE_STATE.DEGRADED,
      layer: FAILURE_LAYER.PROCESS,
      reachable: true,
      identityVerified: false,
      identityState: 'unknown',
      detail: `health_http_${probe.status}`,
      status: probe.status,
      identity: null,
    };
  }

  const identity = readIdentity(probe.body);
  const identityState = verifyIdentity(identity, expected);
  const reportedUnhealthy = probe.body && (probe.body.ok === false || probe.body.healthy === false);

  if (reportedUnhealthy) {
    return {
      state: NODE_STATE.DEGRADED,
      layer: FAILURE_LAYER.PROCESS,
      reachable: true,
      identityVerified: identityState === 'match',
      identityState,
      detail: 'health_endpoint_reported_unhealthy',
      status: probe.status ?? null,
      identity,
    };
  }

  if (identityState === 'mismatch') {
    return {
      state: NODE_STATE.DEGRADED,
      layer: FAILURE_LAYER.IDENTITY,
      reachable: true,
      identityVerified: false,
      identityState,
      detail: 'unexpected_bot_identity',
      status: probe.status ?? null,
      identity,
    };
  }

  return {
    state: NODE_STATE.ONLINE,
    layer: FAILURE_LAYER.NONE,
    reachable: true,
    identityVerified: identityState === 'match',
    identityState,
    detail: identityState === 'unconfigured' ? 'identity_not_configured' : 'ok',
    status: probe.status ?? null,
    identity,
  };
}

/**
 * Turns a Docker-style `/containers/{id}/json` payload into a small state.
 *
 * `State.Running` is the container, not the bot: a running container whose
 * process exited is `running` here and must still be reported as a process
 * failure by `combineHealthSignals`.
 */
export function classifyContainer(container) {
  if (!container || typeof container !== 'object') {
    return { state: 'unknown', running: null, status: 'unknown', startedAt: null, detail: 'container_status_unavailable' };
  }
  const state = container.State || container.state || {};
  const running = typeof state.Running === 'boolean' ? state.Running : typeof state.running === 'boolean' ? state.running : null;
  const restarting = state.Restarting === true || state.restarting === true;
  const status = String(state.Status || state.status || 'unknown');
  const startedAt = state.StartedAt || state.startedAt || null;

  if (restarting || status === 'restarting') {
    return { state: 'restarting', running: Boolean(running), status, startedAt, detail: 'container_restarting' };
  }
  if (running === false || status === 'exited' || status === 'dead' || status === 'created') {
    return { state: 'stopped', running: false, status, startedAt, detail: `container_${status}` };
  }
  if (running === true) {
    return { state: 'running', running: true, status, startedAt, detail: 'container_running' };
  }
  return { state: 'unknown', running: null, status, startedAt, detail: 'container_status_unknown' };
}

/**
 * Combines the two independent observations.
 *
 * Rules, in order:
 *   - a stopped container is a container failure, whatever the HTTP probe says;
 *   - a restarting container is reported as restarting;
 *   - a running container whose health probe cannot connect is a *process*
 *     failure, not a network one — the host is clearly up, since Docker just
 *     answered;
 *   - without container information, the probe classification stands.
 */
export function combineHealthSignals({ probe, container, expectedApplicationId = null, expectedBotId = null } = {}) {
  const probeResult = classifyProbe(probe, { expectedApplicationId, expectedBotId });
  const containerResult = container ? classifyContainer(container) : null;

  if (!containerResult || containerResult.state === 'unknown') return { ...probeResult, container: containerResult };

  if (containerResult.state === 'stopped') {
    return {
      ...probeResult,
      state: NODE_STATE.STOPPED,
      layer: FAILURE_LAYER.CONTAINER,
      reachable: false,
      detail: containerResult.detail,
      container: containerResult,
    };
  }

  if (containerResult.state === 'restarting') {
    return {
      ...probeResult,
      state: NODE_STATE.RESTARTING,
      layer: FAILURE_LAYER.CONTAINER,
      reachable: false,
      detail: containerResult.detail,
      container: containerResult,
    };
  }

  if (containerResult.state === 'running' && probeResult.state !== NODE_STATE.ONLINE) {
    // Docker just answered on this host, so a refused/timed-out health probe is
    // not a network problem: the container is up and the process inside it is
    // not answering. That is the process failure the dashboard must show.
    const layer = [FAILURE_LAYER.UNVERIFIED, FAILURE_LAYER.NETWORK].includes(probeResult.layer)
      ? FAILURE_LAYER.PROCESS
      : probeResult.layer;
    return {
      ...probeResult,
      state: NODE_STATE.DEGRADED,
      layer,
      reachable: true,
      detail: probeResult.detail === 'no_health_endpoint' ? 'process_health_unverifiable' : probeResult.detail,
      container: containerResult,
    };
  }

  return { ...probeResult, container: containerResult };
}

/** Whether a restart may be attempted over the node's own HTTP endpoint. */
export function canUseGracefulRestart(health) {
  return Boolean(health && health.reachable && (health.state === NODE_STATE.ONLINE || health.state === NODE_STATE.DEGRADED) && health.layer !== FAILURE_LAYER.CREDENTIALS);
}

/** Milliseconds the node has been continuously online, or null. */
export function computeUptime({ onlineSince = null, now = Date.now() } = {}) {
  if (!onlineSince) return null;
  const started = new Date(onlineSince).getTime();
  if (!Number.isFinite(started)) return null;
  return Math.max(0, Number(now) - started);
}

/** A short "2h 14m" form for an elapsed duration. */
export function formatDuration(ms) {
  const amount = Number(ms);
  if (!Number.isFinite(amount) || amount < 0) return 'unknown';
  const seconds = Math.floor(amount / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Counts by state, for a status summary line. */
export function summarizeStates(statuses = []) {
  const counts = { online: 0, degraded: 0, restarting: 0, stopped: 0, unreachable: 0, unknown: 0 };
  for (const status of statuses) {
    const state = status?.state && status.state in counts ? status.state : NODE_STATE.UNKNOWN;
    counts[state] += 1;
  }
  return counts;
}

/** A one-line summary such as `2 online · 1 stopped`. */
export function describeStates(statuses = []) {
  const counts = summarizeStates(statuses);
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${count} ${state}`)
    .join(' · ') || 'no nodes';
}
