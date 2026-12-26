/**
 * The managed-bot registry: shape, validation and the safe public view.
 *
 * A registry entry is keyed by a stable slug (`primebot`), never by a Discord
 * username — a username can be renamed or claimed by someone else, and it is
 * not an identity. Every node carries its own configuration so two nodes of the
 * same bot can live on different providers, or behind different adapters.
 *
 * Validation here is structural only. A node whose health URL has not been
 * filled in yet is still a valid registration; it simply cannot be monitored or
 * restarted until it is configured, and `nodeReadiness` says exactly what is
 * missing. Refusing the registration instead would make `/register-bot` useless
 * for the first step of a two-step setup.
 *
 * Pure module: no I/O, no imports.
 */

export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const APPLICATION_ID_PATTERN = /^\d{17,20}$/;
export const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const MAX_NODES_PER_BOT = 20;
export const MAX_AUTHORIZED_IDS = 50;

export const NODE_CONFIG_KEYS = [
  'healthUrl',
  'managementUrl',
  'expectedApplicationId',
  'expectedBotId',
  'containerId',
  'dockerHost',
  'region',
  'notes',
  'order',
  'cooldownSeconds',
];

export const NODE_CREDENTIAL_KEYS = ['signingSecret', 'dockerCa', 'dockerCert', 'dockerKey', 'apiToken', 'databaseUrl'];

export function normalizeBotId(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function normalizeNodeId(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function isValidBotId(value) {
  return ID_PATTERN.test(normalizeBotId(value));
}

export function isValidNodeId(value) {
  return ID_PATTERN.test(normalizeNodeId(value));
}

function error(field, code, message) {
  return { field, code, message };
}

function normalizeIdList(value) {
  if (value == null || value === '') return [];
  const list = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
  return [...new Set(list.map((entry) => String(entry).trim()).filter(Boolean))];
}

function isHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validates and canonicalises one node.
 *
 * Unknown configuration keys are rejected rather than copied: a typo such as
 * `helthUrl` would otherwise be stored, ignored, and reported as "no health
 * endpoint" forever.
 */
export function validateNodeRecord(botId, input = {}, { adapterIds = null, index = 0 } = {}) {
  const errors = [];
  const nodeId = normalizeNodeId(input.nodeId ?? input.node_id ?? input.id);

  if (!isValidNodeId(nodeId)) {
    errors.push(error('nodeId', 'invalid_node_id', 'node id must be 1-32 characters of a-z, 0-9, _ or - starting with a letter or digit'));
  }

  const adapter = input.adapter ? String(input.adapter).trim() : null;
  if (input.adapter != null && !adapter) errors.push(error('adapter', 'invalid_adapter', 'adapter must be a non-empty string'));
  if (adapter && Array.isArray(adapterIds) && adapterIds.length && !adapterIds.includes(adapter)) {
    errors.push(error('adapter', 'unknown_adapter', `adapter "${adapter}" is not registered with this manager`));
  }

  const rawConfig = input.config && typeof input.config === 'object' && !Array.isArray(input.config) ? input.config : {};
  const config = {};
  for (const [key, value] of Object.entries(rawConfig)) {
    if (!NODE_CONFIG_KEYS.includes(key)) {
      errors.push(error(`config.${key}`, 'unknown_config_key', `unknown node configuration key "${key}"`));
      continue;
    }
    if (value == null || value === '') continue;
    if ((key === 'healthUrl' || key === 'managementUrl') && !isHttpUrl(value)) {
      errors.push(error(`config.${key}`, 'invalid_url', `${key} must be an http(s) URL`));
      continue;
    }
    if (key === 'expectedApplicationId' && !APPLICATION_ID_PATTERN.test(String(value))) {
      errors.push(error('config.expectedApplicationId', 'invalid_application_id', 'expectedApplicationId must be a Discord application id'));
      continue;
    }
    if (key === 'order') {
      const order = Number(value);
      if (!Number.isFinite(order)) {
        errors.push(error('config.order', 'invalid_order', 'order must be a number'));
        continue;
      }
      config.order = Math.trunc(order);
      continue;
    }
    if (key === 'cooldownSeconds') {
      const cooldown = Number(value);
      if (!Number.isFinite(cooldown) || cooldown < 0 || cooldown > 86400) {
        errors.push(error('config.cooldownSeconds', 'invalid_cooldown', 'cooldownSeconds must be between 0 and 86400'));
        continue;
      }
      config.cooldownSeconds = Math.trunc(cooldown);
      continue;
    }
    config[key] = typeof value === 'string' ? value.trim() : value;
  }

  const rawCredentials = input.credentials && typeof input.credentials === 'object' && !Array.isArray(input.credentials) ? input.credentials : {};
  const credentials = {};
  for (const [key, value] of Object.entries(rawCredentials)) {
    if (!NODE_CREDENTIAL_KEYS.includes(key)) {
      errors.push(error(`credentials.${key}`, 'unknown_credential_key', `unknown node credential "${key}"`));
      continue;
    }
    if (value == null || value === '') continue;
    credentials[key] = String(value);
  }

  return {
    ok: errors.length === 0,
    errors,
    value: {
      botId,
      nodeId,
      adapter,
      config,
      credentials,
      position: Number.isFinite(Number(input.position)) ? Number(input.position) : index,
    },
  };
}

/**
 * Validates and canonicalises one bot registration.
 *
 * `nodes` is required and must be non-empty, because a bot with no node cannot
 * be monitored or restarted. Individual node readiness is checked separately.
 */
export function validateBotRecord(input = {}, { adapterIds = null } = {}) {
  const errors = [];
  const botId = normalizeBotId(input.botId ?? input.bot_id ?? input.id);
  const botName = String(input.botName ?? input.bot_name ?? input.name ?? '').trim();
  const discordApplicationId = String(input.discordApplicationId ?? input.discord_application_id ?? input.applicationId ?? '').trim();
  const hostingProvider = String(input.hostingProvider ?? input.hosting_provider ?? input.provider ?? '').trim().toLowerCase();
  const managementAdapter = String(input.managementAdapter ?? input.management_adapter ?? input.adapter ?? '').trim();

  if (!isValidBotId(botId)) {
    errors.push(error('botId', 'invalid_bot_id', 'bot id must be 1-32 characters of a-z, 0-9, _ or - starting with a letter or digit'));
  }
  if (!botName || botName.length > 80) errors.push(error('botName', 'invalid_bot_name', 'bot name must be 1-80 characters'));
  if (!APPLICATION_ID_PATTERN.test(discordApplicationId)) {
    errors.push(error('discordApplicationId', 'invalid_application_id', 'discord application id must be a Discord application id'));
  }
  if (!PROVIDER_PATTERN.test(hostingProvider)) {
    errors.push(error('hostingProvider', 'invalid_hosting_provider', 'hosting provider must be a short slug such as wispbyte, docker or vps'));
  }
  if (!managementAdapter) {
    errors.push(error('managementAdapter', 'missing_adapter', 'a management adapter is required'));
  } else if (Array.isArray(adapterIds) && adapterIds.length && !adapterIds.includes(managementAdapter)) {
    errors.push(error('managementAdapter', 'unknown_adapter', `adapter "${managementAdapter}" is not registered with this manager`));
  }

  const cooldownSeconds = input.cooldownSeconds ?? input.cooldown_seconds ?? 60;
  if (!Number.isFinite(Number(cooldownSeconds)) || Number(cooldownSeconds) < 0 || Number(cooldownSeconds) > 86400) {
    errors.push(error('cooldownSeconds', 'invalid_cooldown', 'cooldown must be between 0 and 86400 seconds'));
  }

  const authorizedUserIds = normalizeIdList(input.authorizedUserIds ?? input.authorized_user_ids);
  const authorizedRoleIds = normalizeIdList(input.authorizedRoleIds ?? input.authorized_role_ids);
  for (const [field, list] of [
    ['authorizedUserIds', authorizedUserIds],
    ['authorizedRoleIds', authorizedRoleIds],
  ]) {
    if (list.length > MAX_AUTHORIZED_IDS) errors.push(error(field, 'too_many_authorized', `at most ${MAX_AUTHORIZED_IDS} ids may be authorized`));
    for (const id of list) {
      if (!/^\d{17,20}$/.test(id)) errors.push(error(field, 'invalid_id', `${field} must contain Discord ids`));
    }
  }

  const rawNodes = Array.isArray(input.nodes) ? input.nodes : [];
  if (rawNodes.length === 0) errors.push(error('nodes', 'missing_nodes', 'at least one node must be registered'));
  if (rawNodes.length > MAX_NODES_PER_BOT) errors.push(error('nodes', 'too_many_nodes', `at most ${MAX_NODES_PER_BOT} nodes are allowed`));

  const nodes = [];
  const seen = new Set();
  for (const [index, rawNode] of rawNodes.entries()) {
    const node = validateNodeRecord(botId, rawNode, { adapterIds, index });
    if (!node.ok) {
      errors.push(...node.errors.map((entry) => ({ ...entry, field: `nodes[${rawNode?.nodeId ?? index}].${entry.field}` })));
      continue;
    }
    if (seen.has(node.value.nodeId)) {
      errors.push(error('nodes', 'duplicate_node_id', `node "${node.value.nodeId}" is listed twice`));
      continue;
    }
    seen.add(node.value.nodeId);
    nodes.push(node.value);
  }

  nodes.sort((left, right) => left.position - right.position || left.nodeId.localeCompare(right.nodeId));

  return {
    ok: errors.length === 0,
    errors,
    value: {
      botId,
      botName,
      discordApplicationId,
      hostingProvider,
      managementAdapter,
      enabled: input.enabled === undefined ? true : Boolean(input.enabled),
      cooldownSeconds: Number(cooldownSeconds),
      authorizedUserIds,
      authorizedRoleIds,
      nodes,
    },
  };
}

/**
 * What a node still needs before it can be monitored or restarted.
 *
 * Kept separate from validation on purpose: registration must be possible
 * before the health URL exists, but the status command must then say why the
 * node is unknown instead of pretending it is offline.
 */
export function nodeReadiness(node = {}, bot = {}) {
  const adapter = node.adapter || bot.managementAdapter || null;
  const config = node.config || {};
  const credentials = node.credentials || {};
  const issues = [];

  if (!config.healthUrl) issues.push('missing_health_url');

  if (adapter === 'http-graceful') {
    if (!config.managementUrl) issues.push('missing_management_url');
    if (!credentials.signingSecret) issues.push('missing_signing_secret');
  }

  if (adapter === 'docker-engine') {
    if (!config.containerId) issues.push('missing_container_id');
    if (!config.dockerHost) issues.push('missing_docker_host');
  }

  const isDocker = adapter === 'docker-engine';
  const nodeCooldown = numberOrNull(node?.config?.cooldownSeconds) ?? numberOrNull(bot?.cooldownSeconds);
  return {
    adapter,
    nodeId: node.nodeId ?? null,
    monitoring: Boolean(config.healthUrl),
    identityConfigured: Boolean(config.expectedApplicationId || config.expectedBotId),
    issues,
    cooldownSeconds: nodeCooldown,
    // Adapter capability is reported separately from readiness: WispByte has no
    // external restart at all, while an HTTP node simply has not been given a
    // restart URL yet. Start/reset/stats/logs exist today only on docker-engine,
    // whose Engine API implements them; the others report unsupported honestly.
    gracefulRestartAdapter: adapter === 'http-graceful',
    externalRestartAdapter: isDocker,
    externalStartAdapter: isDocker,
    resetSupported: isDocker,
    statsSupported: isDocker,
    logsSupported: isDocker,
  };
}

function numberOrNull(value) {
  return value == null || value === '' ? null : Number(value);
}

/**
 * The registry entry with every credential and URL removed.
 *
 * This is what embeds render and what a `/status` reply can safely include.
 * Health and management URLs are omitted too: a management URL may carry a
 * token in its query string on some providers, and staff only need to know that
 * the node is configured.
 */
export function publicBotView(bot) {
  if (!bot) return null;
  return {
    botId: bot.botId,
    botName: bot.botName,
    discordApplicationId: bot.discordApplicationId,
    hostingProvider: bot.hostingProvider,
    managementAdapter: bot.managementAdapter,
    enabled: bot.enabled !== false,
    cooldownSeconds: bot.cooldownSeconds,
    authorizedUserCount: (bot.authorizedUserIds || []).length,
    authorizedRoleCount: (bot.authorizedRoleIds || []).length,
    nodes: (bot.nodes || []).map((node) => {
      const readiness = nodeReadiness(node, bot);
      return {
        nodeId: node.nodeId,
        adapter: readiness.adapter,
        monitoring: readiness.monitoring,
        identityConfigured: readiness.identityConfigured,
        issues: readiness.issues,
      };
    }),
  };
}

function looksLikeBotMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if ('botId' in value || 'bot_id' in value) return false;
  return true;
}

/**
 * Accepts the registry-file shapes an operator is likely to write:
 *
 *   { "bots": [ ... ] }
 *   { "bots": { "primebot": { ... } } }
 *   [ ... ]
 *   { "primebot": { ... } }
 *
 * A map key supplies `botId` when the entry omits it, and each node key supplies
 * `nodeId`, so the example in the documentation works as written.
 */
export function normalizeRegistryDocument(document) {
  const entries = [];

  const normalizeEntry = (value, key = null) => {
    if (!value || typeof value !== 'object') return null;
    const entry = { ...value };
    if (!entry.botId && (entry.bot_id || entry.id)) entry.botId = entry.bot_id || entry.id;
    if (key && !entry.botId) entry.botId = key;
    if (Array.isArray(entry.nodes)) {
      entry.nodes = entry.nodes.map((node) => ({
        ...(node && typeof node === 'object' ? node : {}),
        nodeId: node?.nodeId ?? node?.node_id ?? node?.id ?? null,
      }));
    } else if (entry.nodes && typeof entry.nodes === 'object') {
      entry.nodes = Object.entries(entry.nodes).map(([nodeId, nodeValue]) => ({
        nodeId,
        ...(nodeValue && typeof nodeValue === 'object' ? nodeValue : {}),
      }));
    }
    return entry;
  };

  if (Array.isArray(document)) {
    entries.push(...document.map((entry) => normalizeEntry(entry)).filter(Boolean));
  } else if (document && typeof document === 'object') {
    if (Array.isArray(document.bots)) {
      entries.push(...document.bots.map((entry) => normalizeEntry(entry)).filter(Boolean));
    } else if (looksLikeBotMap(document.bots)) {
      for (const [key, value] of Object.entries(document.bots)) {
        const entry = normalizeEntry(value, key);
        if (entry) entries.push(entry);
      }
    } else if (looksLikeBotMap(document)) {
      for (const [key, value] of Object.entries(document)) {
        const entry = normalizeEntry(value, key);
        if (entry) entries.push(entry);
      }
    }
  }

  return entries;
}

/** Parses a registry file's text and returns normalized entries plus errors. */
export function parseRegistryFile(text) {
  let document;
  try {
    document = JSON.parse(String(text ?? ''));
  } catch (parseError) {
    return { ok: false, errors: [error('$', 'invalid_json', `registry file is not valid JSON: ${parseError.message}`)], entries: [] };
  }
  const entries = normalizeRegistryDocument(document);
  if (!entries.length) {
    return { ok: false, errors: [error('$', 'empty_registry', 'registry file contains no bot entries')], entries: [] };
  }
  return { ok: true, errors: [], entries };
}
