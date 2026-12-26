/**
 * Manual operator adapter.
 *
 * The honest option for a host with no automation the manager is allowed to
 * use. It monitors through the health endpoint and reports that a human must
 * restart the process; it never pretends a request was sent.
 */
import { probeHttpHealth, DEFAULT_HEALTH_TIMEOUT_MS } from './http-probe.js';

export const ID = 'manual';
export const MANUAL_RESTART_REQUIRED = 'manual_restart_required';

export function createManualAdapter() {
  return {
    id: ID,
    label: 'Manual operator restart',
    supportsGracefulRestart: false,
    supportsExternalRestart: false,
    capabilityReason: MANUAL_RESTART_REQUIRED,

    describe() {
      return {
        id: ID,
        label: 'Manual operator restart',
        graceful: false,
        external: false,
        reason: MANUAL_RESTART_REQUIRED,
        note: 'Monitoring only. An operator restarts the node through the hosting panel.',
      };
    },

    async getStatus() {
      return { state: 'unknown', running: null, status: 'unknown', detail: 'no_container_api' };
    },

    async getHealth(node, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl } = {}) {
      return probeHttpHealth({ url: node?.config?.healthUrl, timeoutMs, fetchImpl });
    },

    async restart() {
      return { ok: false, unsupported: true, reason: MANUAL_RESTART_REQUIRED };
    },
  };
}
