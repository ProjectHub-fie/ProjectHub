/**
 * WispByte.
 *
 * WispByte does not publish a supported, authenticated restart API that this
 * project can rely on, so this adapter deliberately performs **no external
 * restart**. Inventing an endpoint would produce a command that reports success
 * while nothing happens — worse than an honest refusal.
 *
 * What the adapter still does is monitor: if a node has a health URL, its
 * process state and identity are checked exactly like any other node. That
 * keeps `/status` useful for WispByte-hosted bots while `/restart` correctly
 * reports that the panel must be restarted by a human.
 */
import { probeHttpHealth, DEFAULT_HEALTH_TIMEOUT_MS } from './http-probe.js';

export const ID = 'wispbyte';
export const WISPBYTE_EXTERNAL_RESTART_UNAVAILABLE = 'wispbyte_no_supported_restart_api';
export const WISPBYTE_NOTE = 'WispByte exposes no supported authenticated restart API. Restart the server from the WispByte panel; the manager can monitor the bot but cannot start a stopped WispByte node.';

export function createWispbyteAdapter() {
  return {
    id: ID,
    label: 'WispByte panel (monitoring only)',
    supportsGracefulRestart: false,
    supportsExternalRestart: false,
    capabilityReason: WISPBYTE_EXTERNAL_RESTART_UNAVAILABLE,

    describe() {
      return {
        id: ID,
        label: 'WispByte panel (monitoring only)',
        graceful: false,
        external: false,
        reason: WISPBYTE_EXTERNAL_RESTART_UNAVAILABLE,
        note: WISPBYTE_NOTE,
      };
    },

    async getStatus() {
      return { state: 'unknown', running: null, status: 'unknown', detail: 'no_container_api' };
    },

    async getHealth(node, { timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl } = {}) {
      return probeHttpHealth({ url: node?.config?.healthUrl, timeoutMs, fetchImpl });
    },

    async restart() {
      return {
        ok: false,
        unsupported: true,
        reason: WISPBYTE_EXTERNAL_RESTART_UNAVAILABLE,
        detail: WISPBYTE_NOTE,
      };
    },
  };
}
