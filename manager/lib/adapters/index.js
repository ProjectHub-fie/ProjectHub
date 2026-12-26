/**
 * The hosting-provider adapter interface and its registry.
 *
 * Every adapter implements the same small contract, so the restart controller
 * never branches on a provider name:
 *
 *   id                        stable adapter id stored in the registry
 *   label                     human name for embeds
 *   supportsGracefulRestart   can ask a *running* process to restart itself
 *   supportsExternalRestart   can ask the hosting layer to start a stopped node
 *   describe()                capability report, used by `/status` and the docs
 *   getStatus(node)           container/host observation (Docker only, today)
 *   getHealth(node, ctx)      one HTTP health probe (raw, unclassified)
 *   restart(node, ctx)        performs a restart in the requested mode
 *
 * New providers are added by writing one of these objects and passing it to
 * `createAdapterRegistry({ adapters: [...] })`; nothing else changes.
 */
import { createDockerEngineAdapter, ID as DOCKER_ID } from './docker-engine.js';
import { createHttpGracefulAdapter, ID as HTTP_ID } from './http-graceful.js';
import { createWispbyteAdapter, ID as WISPBYTE_ID } from './wispbyte.js';
import { createManualAdapter, ID as MANUAL_ID } from './manual.js';

export const ADAPTER_IDS = [HTTP_ID, DOCKER_ID, WISPBYTE_ID, MANUAL_ID];

export function defaultAdapters() {
  return [
    createHttpGracefulAdapter(),
    createDockerEngineAdapter(),
    createWispbyteAdapter(),
    createManualAdapter(),
  ];
}

/** Resolves adapter ids to implementations, and rejects an unknown id. */
export function createAdapterRegistry({ adapters = null } = {}) {
  const list = Array.isArray(adapters) && adapters.length ? adapters : defaultAdapters();
  const map = new Map();
  for (const adapter of list) {
    if (!adapter?.id) throw new Error('every adapter must declare an id');
    map.set(adapter.id, adapter);
  }

  const registry = {
    ids: [...map.keys()],
    get(id) {
      return map.get(String(id)) || null;
    },
    has(id) {
      return map.has(String(id));
    },
    list() {
      return [...map.values()];
    },
    /**
     * The support matrix, including the honest refusals.
     *
     * This is what the README's provider table is generated from, and what
     * `/status` shows when a node has no external restart capability.
     */
    capabilityMatrix() {
      return [...map.values()].map((adapter) => {
        const described = typeof adapter.describe === 'function' ? adapter.describe() : {};
        return {
          id: adapter.id,
          label: adapter.label || adapter.id,
          graceful: Boolean(adapter.supportsGracefulRestart),
          external: Boolean(adapter.supportsExternalRestart),
          start: Boolean(adapter.supportsExternalStart),
          reset: Boolean(adapter.supportsReset),
          stats: Boolean(adapter.supportsStats),
          logs: Boolean(adapter.supportsLogs),
          reason: adapter.capabilityReason || described.reason || null,
          note: described.note || null,
        };
      });
    },
  };

  return registry;
}

export { DOCKER_ID, HTTP_ID, WISPBYTE_ID, MANUAL_ID };
