/**
 * Graceful restart through a node's own authenticated management endpoint.
 *
 * This adapter only ever talks to a node that answered a health probe a moment
 * ago. It has no external restart capability at all: a stopped process cannot
 * receive an HTTP request, and pretending otherwise is exactly the assumption
 * the restart algorithm forbids. When a node is unreachable the controller must
 * use a hosting-provider adapter instead.
 *
 * The request is signed (method, path, timestamp, nonce, body hash) with a
 * per-node secret. The manager never sends that secret anywhere except in the
 * HMAC, and never returns the endpoint's response body — it could echo a token.
 */
import { probeHttpHealth, DEFAULT_HEALTH_TIMEOUT_MS } from './http-probe.js';
import { signedHeaders } from '../crypto.js';

export const ID = 'http-graceful';

function urlPath(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

export function createHttpGracefulAdapter() {
  return {
    id: ID,
    label: 'Signed HTTP graceful restart',
    supportsGracefulRestart: true,
    supportsExternalRestart: false,

    describe() {
      return {
        id: ID,
        label: 'Signed HTTP graceful restart',
        graceful: true,
        external: false,
        note: 'Requires an authenticated /restart-compatible endpoint running inside the target bot process.',
      };
    },

    /** No container API: the HTTP probe is the only observation available. */
    async getStatus() {
      return { state: 'unknown', running: null, status: 'unknown', detail: 'no_container_api' };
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

    async restart(node, { mode = 'graceful', operationId, actor = {}, reason = null, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl } = {}) {
      if (mode !== 'graceful') return { ok: false, reason: 'graceful_restart_only' };

      const managementUrl = node?.config?.managementUrl;
      const secret = node?.credentials?.signingSecret;
      if (!managementUrl) return { ok: false, reason: 'missing_management_url' };
      if (!secret) return { ok: false, reason: 'missing_signing_secret' };

      const path = urlPath(managementUrl);
      if (!path) return { ok: false, reason: 'invalid_management_url' };

      const body = JSON.stringify({
        botId: node.botId,
        nodeId: node.nodeId,
        operationId,
        requestedBy: actor.userId || null,
        reason: reason ? String(reason).slice(0, 200) : null,
      });
      const headers = {
        'content-type': 'application/json',
        accept: 'application/json',
        ...signedHeaders({ secret, botId: node.botId, nodeId: node.nodeId, method: 'POST', path, body }),
      };

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS));
      try {
        const response = await (fetchImpl || globalThis.fetch)(managementUrl, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
          redirect: 'error',
        });
        if (response.status === 200 || response.status === 202 || response.status === 204) {
          return { ok: true, mode: 'graceful', status: response.status };
        }
        return { ok: false, reason: 'management_endpoint_rejected', status: response.status };
      } catch (error) {
        return {
          ok: false,
          reason: error?.name === 'AbortError' ? 'management_endpoint_timeout' : 'management_endpoint_unreachable',
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
