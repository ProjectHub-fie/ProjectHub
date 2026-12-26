/**
 * External restart through the Docker Engine API.
 *
 * This is the one *verified* mechanism shipped here that can start a completely
 * stopped node: `POST /containers/{id}/restart` is part of Docker's documented
 * Engine API, is authenticated by the daemon itself (a Unix socket, or TLS
 * client certificates for a remote daemon), and starts a container that is not
 * currently running.
 *
 * It still cannot prove the bot process inside the container is healthy, so the
 * controller always follows the restart with the node's own health endpoint.
 * Without a health URL the outcome is reported as unverified, not as success.
 *
 * Plaintext TCP is refused for any non-loopback host. Docker's `tcp://` syntax
 * has no authentication, and a manager that will happily send a restart command
 * to an unauthenticated remote daemon is worse than one that cannot.
 */
import http from 'node:http';
import https from 'node:https';
import { classifyContainer } from '../health.js';
import { probeHttpHealth, DEFAULT_HEALTH_TIMEOUT_MS } from './http-probe.js';
import { signedHeaders } from '../crypto.js';

export const ID = 'docker-engine';

const CONTAINER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1']);

/** Parses the registry's `dockerHost` value into connection options. */
export function parseDockerHost(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return { ok: false, reason: 'missing_docker_host' };

  if (value.startsWith('unix://')) {
    const socketPath = value.slice('unix://'.length);
    if (!socketPath.startsWith('/')) return { ok: false, reason: 'invalid_docker_host' };
    return { ok: true, kind: 'unix', socketPath, secure: false };
  }

  try {
    const normalized = value.startsWith('tcp://') ? value.replace(/^tcp:\/\//, 'http://') : value;
    const url = new URL(normalized);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return { ok: false, reason: 'invalid_docker_host' };
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const secure = url.protocol === 'https:';
    if (!secure && !LOOPBACK.has(hostname)) return { ok: false, reason: 'insecure_docker_host' };
    return {
      ok: true,
      kind: 'tcp',
      secure,
      hostname,
      port: Number(url.port || (secure ? 2376 : 2375)),
      basePath: url.pathname.replace(/\/+$/, ''),
    };
  } catch {
    return { ok: false, reason: 'invalid_docker_host' };
  }
}

function urlPath(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function containerPath(parsed, node, suffix = '') {
  const id = node?.config?.containerId;
  if (!id || !CONTAINER_ID_PATTERN.test(String(id))) return { ok: false, reason: 'invalid_container_id' };
  const base = parsed.kind === 'tcp' ? parsed.basePath : '';
  return { ok: true, path: `${base}/containers/${encodeURIComponent(String(id))}${suffix}` };
}

function nodeRequest({ parsed, credentials, path, method, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const common = {
      path,
      method,
      headers: { host: 'docker' },
      timeout: Math.max(500, Number(timeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS),
    };

    const options = parsed.kind === 'unix'
      ? { ...common, socketPath: parsed.socketPath }
      : {
          ...common,
          hostname: parsed.hostname,
          port: parsed.port,
          ...(parsed.secure
            ? {
                ca: credentials?.dockerCa || undefined,
                cert: credentials?.dockerCert || undefined,
                key: credentials?.dockerKey || undefined,
                rejectUnauthorized: true,
              }
            : {}),
        };

    const library = parsed.secure ? https : http;
    const request = library.request(options, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, raw: Buffer.concat(chunks) }));
    });

    request.on('timeout', () => {
      const error = new Error('container api request timed out');
      error.code = 'ETIMEDOUT';
      request.destroy(error);
    });
    request.on('error', reject);
    request.end();
  });
}

/**
 * Docker stream-multiplexed log frames.
 *
 * A non-TTY container emits each log line as an 8-byte header (stream type byte,
 * 3 reserved bytes, 4-byte big-endian length) followed by the payload. A TTY
 * container emits raw text. `parseDockerLogFrames` decodes both; anything it
 * cannot decode is split on newlines so the caller still gets the tail.
 */
export function parseDockerLogFrames(buffer) {
  if (!buffer || !buffer.length) return [];
  const framed = buffer.length >= 8 && [0, 1, 2].includes(buffer[0]) && buffer.readUInt32BE(4) <= buffer.length - 8;
  if (!framed) {
    return buffer
      .toString('utf8')
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter(Boolean);
  }

  const lines = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const size = buffer.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + size > buffer.length) break;
    lines.push(buffer.subarray(offset, offset + size).toString('utf8').trimEnd());
    offset += size;
  }
  return lines.filter(Boolean);
}

export function createDockerEngineAdapter({ transport = nodeRequest } = {}) {
  async function call(node, { suffix = '', method, timeoutMs }) {
    const parsed = parseDockerHost(node?.config?.dockerHost);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    const target = containerPath(parsed, node, suffix);
    if (!target.ok) return { ok: false, reason: target.reason };

    try {
      const response = await transport({
        parsed,
        credentials: node.credentials || {},
        path: target.path,
        method,
        timeoutMs,
      });
      let body = null;
      if (response?.raw?.length) {
        const text = response.raw.toString('utf8');
        if (text.trimStart().startsWith('{')) {
          try {
            body = JSON.parse(text);
          } catch {
            body = null;
          }
        }
      }
      return { ok: true, status: response?.status ?? null, body, raw: response?.raw || null };
    } catch (error) {
      return { ok: false, reason: 'container_api_unreachable', code: error?.code || 'REQUEST_FAILED' };
    }
  }

  async function containerAction(node, { suffix, method, timeoutMs, failureReason }) {
    const result = await call(node, { suffix, method, timeoutMs });
    if (!result.ok) return { ok: false, reason: result.reason, code: result.code || null };
    if (result.status === 404) return { ok: false, reason: 'container_not_found', status: result.status };
    if (typeof result.status !== 'number' || result.status >= 300) {
      return { ok: false, reason: failureReason, status: result.status ?? null };
    }
    return { ok: true, status: result.status };
  }

  return {
    id: ID,
    label: 'Docker Engine API (external restart)',
    supportsGracefulRestart: false,
    supportsExternalRestart: true,
    supportsExternalStart: true,
    supportsReset: true,
    supportsStats: true,
    supportsLogs: true,

    describe() {
      return {
        id: ID,
        label: 'Docker Engine API (external restart)',
        graceful: false,
        external: true,
        start: true,
        reset: true,
        stats: true,
        logs: true,
        note: 'Requires a local Docker socket or a TLS-authenticated remote daemon. Verified against the documented Engine API.',
      };
    },

    async getStatus(node, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
      const result = await call(node, { suffix: '/json', method: 'GET', timeoutMs });
      if (!result.ok) return { state: 'unknown', running: null, status: 'unknown', detail: result.reason, error: result.code || null };
      if (result.status === 404) return { state: 'unknown', running: null, status: 'missing', detail: 'container_not_found' };
      if (typeof result.status === 'number' && result.status >= 400) {
        return { state: 'unknown', running: null, status: String(result.status), detail: 'container_api_rejected' };
      }
      return classifyContainer(result.body);
    },

    async getHealth(node, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl } = {}) {
      const url = node?.config?.healthUrl;
      const secret = node?.credentials?.signingSecret;
      const path = urlPath(url);
      const headers = secret && path
        ? signedHeaders({ secret, botId: node.botId, nodeId: node.nodeId, method: 'GET', path, body: null })
        : {};
      return probeHttpHealth({ url, timeoutMs, headers, fetchImpl });
    },

    async restart(node, { mode = 'external', timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
      if (mode !== 'external') return { ok: false, reason: 'external_restart_only' };
      const result = await containerAction(node, { suffix: '/restart?t=10', method: 'POST', timeoutMs, failureReason: 'container_api_rejected' });
      return result.ok ? { ...result, mode: 'external' } : result;
    },

    /** Starts a stopped container. `304 Already Started` is a success. */
    async start(node, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
      const result = await call(node, { suffix: '/start', method: 'POST', timeoutMs });
      if (!result.ok) return { ok: false, reason: result.reason, code: result.code || null };
      if (result.status === 304) return { ok: true, mode: 'start', reason: 'already_started', status: 304 };
      if (result.status === 404) return { ok: false, reason: 'container_not_found', status: 404 };
      const action = await containerAction(node, { suffix: '/start', method: 'POST', timeoutMs, failureReason: 'container_api_rejected' });
      return action.ok ? { ...action, mode: 'start' } : action;
    },

    /** Stops a container gracefully. `304 Already Stopped` is a success. */
    async stop(node, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
      const result = await call(node, { suffix: '/stop?t=10', method: 'POST', timeoutMs });
      if (!result.ok) return { ok: false, reason: result.reason, code: result.code || null };
      if (result.status === 304) return { ok: true, mode: 'stop', reason: 'already_stopped', status: 304 };
      if (result.status === 404) return { ok: false, reason: 'container_not_found', status: 404 };
      const action = await containerAction(node, { suffix: '/stop?t=10', method: 'POST', timeoutMs, failureReason: 'container_api_rejected' });
      return action.ok ? { ...action, mode: 'stop' } : action;
    },

    /** Live-ish container stats. A stopped container returns an empty set. */
    async getStats(node, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
      const result = await call(node, { suffix: '/stats?stream=false', method: 'GET', timeoutMs });
      if (!result.ok) return { ok: false, reason: result.reason, code: result.code || null };
      if (result.status === 404) return { ok: false, reason: 'container_not_found', status: 404 };
      if (typeof result.status === 'number' && result.status >= 400) return { ok: false, reason: 'container_api_rejected', status: result.status };
      return { ok: true, stats: result.body };
    },

    /** The tail of the container's stderr/stdout, newest last. */
    async getLogs(node, { limit = 40, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
      const tail = Math.max(1, Math.min(200, Number(limit) || 40));
      const result = await call(node, { suffix: `/logs?stderr=1&stdout=1&timestamps=1&tail=${tail}`, method: 'GET', timeoutMs });
      if (!result.ok) return { ok: false, reason: result.reason, code: result.code || null };
      if (result.status === 404) return { ok: false, reason: 'container_not_found', status: 404 };
      if (typeof result.status === 'number' && result.status >= 400) return { ok: false, reason: 'container_api_rejected', status: result.status };
      return { ok: true, lines: parseDockerLogFrames(result.raw || Buffer.alloc(0)) };
    },
  };
}
