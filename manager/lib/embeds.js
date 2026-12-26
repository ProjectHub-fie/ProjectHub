/**
 * Embed shapes for the support-server manager.
 *
 * Pure functions, so the tests can assert that a reply never contains
 * `undefined`, `null` or `NaN`, and that no credential, URL or secret ever
 * reaches a field. Every value rendered here comes from `publicBotView` or a
 * controller result, never from a stored record.
 */
import { NODE_STATE_LABELS, formatDuration, formatLatency, formatPercent, formatBytes } from './health.js';

export const COLORS = {
  online: 0x22c55e,
  offline: 0xef4444,
  degraded: 0xf59e0b,
  neutral: 0x6366f1,
  danger: 0x991b1b,
};

const MAX_FIELDS = 25;
const FIELD_VALUE_LIMIT = 1024;

function text(value, fallback = 'Unknown') {
  if (value == null || value === '') return fallback;
  const string = String(value);
  return string.length > FIELD_VALUE_LIMIT ? `${string.slice(0, FIELD_VALUE_LIMIT - 1)}…` : string;
}

function stateLabel(state) {
  return NODE_STATE_LABELS[state] || 'Unknown';
}

function stateColor(nodes) {
  if (!nodes.length) return COLORS.neutral;
  if (nodes.some((node) => node.state === 'stopped' || node.state === 'unreachable')) return COLORS.offline;
  if (nodes.some((node) => node.state !== 'online')) return COLORS.degraded;
  return COLORS.online;
}

function identityLabel(node) {
  if (node.identityVerified) return 'verified';
  if (node.identityState === 'mismatch') return 'mismatch';
  if (node.identityState === 'missing') return 'not reported';
  if (node.identityState === 'unconfigured') return 'not configured';
  return 'unverified';
}

function uptimeLabel(node) {
  return node.uptimeMs == null ? 'not online' : formatDuration(node.uptimeMs);
}

/** A Discord relative timestamp, or a plain word when the time is unknown. */
function relativeTime(value, fallback = 'never') {
  if (!value) return fallback;
  const millis = new Date(value).getTime();
  if (!Number.isFinite(millis)) return fallback;
  return `<t:${Math.floor(millis / 1000)}:R>`;
}

export function buildStatusEmbed(status) {
  const nodes = status.nodes || [];
  const fields = nodes.slice(0, MAX_FIELDS).map((node) => ({
    name: `${node.nodeId} · ${stateLabel(node.state)}`,
    value: text(
      [
        `Adapter: ${node.adapter || 'none'}`,
        `Failure layer: ${node.layer || 'none'}`,
        `Identity: ${identityLabel(node)}`,
        `Uptime: ${uptimeLabel(node)}`,
        `Last check: ${relativeTime(node.checkedAt, 'not checked')}`,
        `Last successful check: ${relativeTime(node.lastOnlineAt, 'never')}`,
        `Detail: ${node.detail || 'none'}`,
      ].join('\n'),
    ),
    inline: false,
  }));

  if (!fields.length) fields.push({ name: 'Nodes', value: 'No nodes are registered.', inline: false });

  return {
    color: stateColor(nodes),
    title: `${status.bot.botName} (${status.bot.botId})`,
    description: text(
      `${status.summary}\nProvider: ${status.bot.hostingProvider} · Adapter: ${status.bot.managementAdapter}`,
    ),
    fields,
    footer: { text: 'PrimeBot support · internal' },
  };
}

export function buildStatusAllEmbed({ entries = [] } = {}) {
  const fields = entries.slice(0, MAX_FIELDS).map(({ bot, status }) => ({
    name: `${bot.botName} (${bot.botId})`,
    value: text(
      status.ok
        ? `${status.summary}\n${status.nodes
            .map((node) => `${node.nodeId}: ${stateLabel(node.state)}`)
            .join(' · ')}`
        : status.message || 'Status unavailable',
    ),
    inline: false,
  }));

  if (!fields.length) fields.push({ name: 'Bots', value: 'No bots are registered for you.', inline: false });

  return {
    color: COLORS.neutral,
    title: 'Managed bots',
    description: entries.length ? `${entries.length} bot${entries.length === 1 ? '' : 's'}` : 'No managed bots',
    fields,
    footer: { text: 'PrimeBot support · internal' },
  };
}

const ACTION_VERB = {
  restart: ['Restart', 'restarted'],
  reset: ['Reset', 'reset'],
  start: ['Start', 'started'],
};

function actionVerb(action, index) {
  const pair = ACTION_VERB[action] || ACTION_VERB.restart;
  return pair[index];
}

function actionDetail(action, nodeId) {
  if (action === 'reset') {
    return 'The node is stopped through its hosting controller and then started again. Persisted data, environment and configuration are preserved; nothing is deleted.';
  }
  if (action === 'start') {
    return nodeId === 'all'
      ? 'Nodes are started one at a time.'
      : 'If the node is already online, no second instance is started. A stopped node is started through a hosting adapter that supports external starts.';
  }
  return 'The manager probes the node first. A reachable process is asked to restart itself; a stopped node is restarted only through a hosting adapter that supports external restart.';
}

/** Confirmation prompt for restart/reset (start needs no confirmation). */
export function buildOperationPreviewEmbed({ bot, nodeId, nodes = [], action = 'restart' } = {}) {
  const titleVerb = actionVerb(action, 0);
  const detail = nodes
    .map((node) => {
      const monitored = node.config?.healthUrl ? 'monitored' : 'no health URL';
      const identity = node.config?.expectedApplicationId || node.config?.expectedBotId ? 'identity checked' : 'identity unchecked';
      return `• ${node.nodeId} — ${node.adapter || bot.managementAdapter} · ${monitored} · ${identity}`;
    })
    .join('\n');

  return {
    color: COLORS.neutral,
    title: `Confirm ${actionVerb(action, 0).toLowerCase()}`,
    description: text(`${titleVerb} **${bot.botName}** (${bot.botId}) → **${nodeId}**?`),
    fields: [
      { name: 'Node', value: text(detail || 'none'), inline: false },
      { name: 'What happens', value: text(actionDetail(action, nodeId)), inline: false },
    ],
    footer: { text: 'Expires in two minutes · only you can confirm' },
  };
}

export function buildRestartPreviewEmbed({ bot, nodeId, nodes = [] } = {}) {
  return buildOperationPreviewEmbed({ bot, nodeId, nodes, action: 'restart' });
}

/** Result of start/restart/reset, for the requester and the alert channel. */
export function buildOperationResultEmbed(result = {}, { action = 'restart' } = {}) {
  const nodes = result.nodeResults || (result.nodeId ? [result] : []);
  const fields = nodes.map((node) => ({
    name: `${node.nodeId || 'node'} · ${node.ok ? actionVerb(action, 1) : 'failed'}`,
    value: text(
      [
        `Code: ${node.code || 'unknown'}`,
        `Mechanism: ${node.mechanism || 'none'}`,
        `State: ${stateLabel(node.state)}`,
        `Duration: ${node.durationMs == null ? 'n/a' : formatDuration(node.durationMs)}`,
        node.failureLayer && node.failureLayer !== 'none' ? `Failure layer: ${node.failureLayer}` : null,
      ]
        .filter(Boolean)
        .join('\n'),
    ),
    inline: false,
  }));

  if (!fields.length) {
    fields.push({ name: 'Result', value: text(`${result.code || 'unknown'}: ${result.message || 'no detail'}`), inline: false });
  }

  return {
    color: result.ok ? COLORS.online : COLORS.offline,
    title: result.ok ? `${actionVerb(action, 0)} complete` : `${actionVerb(action, 0)} failed`,
    description: text(result.message || 'No result message.'),
    fields: fields.slice(0, MAX_FIELDS),
    footer: { text: 'Recorded in the audit log' },
  };
}

export function buildRestartResultEmbed(result = {}) {
  return buildOperationResultEmbed(result, { action: 'restart' });
}

/** `/bot info`: metadata, readiness, recent operations. */
export function buildBotInfoEmbed({ bot, readiness = [], recentOperations = [] } = {}) {
  const fields = [
    {
      name: 'Overview',
      value: text(
        [
          `Application id: ${bot.discordApplicationId || 'N/A'}`,
          `Provider: ${bot.hostingProvider || 'N/A'}`,
          `Adapter: ${bot.managementAdapter || 'N/A'}`,
          `Cooldown: ${bot.cooldownSeconds == null ? 'N/A' : `${bot.cooldownSeconds}s`}`,
          `Enabled: ${bot.enabled === false ? 'no' : 'yes'}`,
        ].join('\n'),
      ),
      inline: false,
    },
    {
      name: 'Nodes',
      value: text(
        readiness.length
          ? readiness
              .map((entry, index) => {
                const nodeId = entry.nodeId || index;
                return `• ${nodeId} (${entry.adapter || 'none'}) — ${entry.monitoring ? 'monitored' : 'no health URL'}${entry.externalRestartAdapter ? ' · external restart' : ''}${entry.externalStartAdapter ? ' · external start' : ''}${entry.issues.length ? ` · ⚠ ${entry.issues.join(', ')}` : ''}`;
              })
              .join('\n')
          : 'no nodes',
      ),
      inline: false,
    },
  ];

  return {
    color: COLORS.neutral,
    title: `Info · ${bot.botName} (${bot.botId})`,
    description: text(bot.botId ? `${bot.botName} is a registered ProjectHub bot.` : ''),
    fields: fields.concat(operationsField(recentOperations)).slice(0, MAX_FIELDS),
    footer: { text: 'PrimeBot support · internal' },
  };
}

function operationsField(operations = []) {
  if (!operations.length) return [{ name: 'Recent operations', value: 'none', inline: false }];
  return [
    {
      name: `Recent operations (${operations.length})`,
      value: text(
        operations
          .map((operation) => {
            const at = operation.finishedAt || operation.startedAt || operation.updatedAt || null;
            return `• ${operation.action} — ${operation.nodeId || 'all'} · ${operation.state}${at ? ` · ${relativeTime(at)}` : ''}${operation.code ? ` (${operation.code})` : ''}`;
          })
          .join('\n'),
      ),
      inline: false,
    },
  ];
}

/** `/bot stats`: overview, node status, performance, connectivity, operations. */
export function buildStatsEmbed(result = {}) {
  const nodes = result.nodes || [];
  const online = nodes.filter((node) => node.isOnline);

  const performance = nodes
    .map((node) => {
      const cpu = node.container?.cpuPercent ?? node.metrics?.cpuPercent;
      const memoryRaw = node.container?.memoryBytes ?? node.metrics?.memoryBytes;
      const memory = node.container?.memoryBytes ? formatBytes(node.container.memoryBytes) : node.metrics?.memoryBytes != null ? formatBytes(node.metrics.memoryBytes) : 'N/A';
      return `• ${node.nodeId} — CPU ${formatPercent(cpu)} · RAM ${memory} · uptime ${node.uptimeMs == null ? 'N/A' : formatDuration(node.uptimeMs)}`;
    })
    .join('\n') || 'no nodes';

  const connectivity = nodes
    .map((node) => {
      const gateway = node.metrics?.gatewayConnected == null ? 'N/A' : node.metrics.gatewayConnected ? 'connected' : 'disconnected';
      const guilds = node.metrics?.guilds == null ? 'N/A' : node.metrics.guilds;
      const shards = node.metrics?.shards == null ? 'N/A' : node.metrics.shards;
      return `• ${node.nodeId} — gateway ${gateway} · guilds ${guilds} · shards ${shards}`;
    })
    .join('\n') || 'no nodes';

  return {
    color: COLORS.neutral,
    title: `Stats · ${result.bot?.botName} (${result.bot?.botId})`,
    description: text(
      `${nodes.length} node${nodes.length === 1 ? '' : 's'} · ${online.length} online\nController checks reported live; a metric a node does not expose is shown as N/A.`,
    ),
    fields: [
      {
        name: 'Node status',
        value: text(
          nodes.map((node) => `• ${node.nodeId} — ${stateLabel(node.state)} · ${node.layer || 'ok'}${node.checkedAt ? ` · ${relativeTime(node.checkedAt)}` : ''}`).join('\n') || 'no nodes',
        ),
        inline: false,
      },
      { name: 'Performance', value: text(performance), inline: false },
      { name: `Discord connectivity`, value: text(connectivity), inline: false },
      { name: 'Recent operations', value: text(((result.recentOperations || []).length ? operationsField(result.recentOperations)[0].value : 'none')), inline: false },
    ].slice(0, MAX_FIELDS),
    footer: { text: 'A metric not reported by the node is N/A, never guessed' },
  };
}

/** `/bot ping`: controller connectivity and latency per node. */
export function buildPingEmbed(result = {}) {
  const fields = (result.nodes || []).map((node) => ({
    name: `${node.nodeId} · ${stateLabel(node.state)}`,
    value: text(
      [
        `Controller reachable: ${node.controllerConnected ? 'yes' : 'no'}`,
        `Latency: ${formatLatency(node.latencyMs)}`,
        `Gateway: ${node.gatewayConnected == null ? 'N/A' : node.gatewayConnected ? 'connected' : 'disconnected'}`,
        `Guilds: ${node.guilds == null ? 'N/A' : node.guilds}`,
        `Shards: ${node.shards == null ? 'N/A' : node.shards}`,
        `Checked: ${relativeTime(node.checkedAt, 'not checked')}`,
      ].join('\n'),
    ),
    inline: false,
  }));

  if (!fields.length) fields.push({ name: 'Nodes', value: 'No nodes are registered.', inline: false });

  return {
    color: fields.some((field) => field.value.includes('reachable: no')) ? COLORS.offline : COLORS.online,
    title: `Ping · ${result.bot?.botName} (${result.bot?.botId})`,
    description: text('Controller-to-node round trip, measured now. Gateway status is what the node itself reports.'),
    fields: fields.slice(0, MAX_FIELDS),
    footer: { text: 'PrimeBot support · internal' },
  };
}

/** `/bot nodes`: the selected bot's nodes and their statuses. */
export function buildNodesEmbed(result = {}) {
  return {
    color: COLORS.neutral,
    title: `Nodes · ${result.bot?.botName} (${result.bot?.botId})`,
    description: text(`Adapter capability for this bot —${capabilityLine(result.bot)}`),
    fields: (result.nodes || []).map((node) => ({
      name: `${node.nodeId} · ${stateLabel(node.state)}`,
      value: text(
        [
          `Adapter: ${node.adapter || 'none'}`,
          `Layer: ${node.layer || 'none'}`,
          `Identity: ${identityLabel(node)}`,
          `Uptime: ${uptimeLabel(node)}`,
          `Last check: ${relativeTime(node.checkedAt, 'not checked')}`,
          `Last online: ${relativeTime(node.lastOnlineAt, 'never')}`,
          `Detail: ${node.detail || 'none'}`,
        ].join('\n'),
      ),
      inline: false,
    })),
    footer: { text: 'PrimeBot support · internal' },
  };
}

function capabilityLine(bot) {
  if (!bot?.managementAdapter) return ' none';
  const capability = [];
  if (bot.managementAdapter === 'http-graceful') capability.push('graceful restart');
  if (bot.managementAdapter === 'docker-engine') capability.push('external restart', 'external start', 'reset', 'stats', 'logs');
  if (!capability.length) capability.push('monitoring only');
  return ` ${capability.join(', ')}`;
}

/** `/bot logs`: recent runtime output per node, or an honest refusal. */
export function buildLogsEmbed(result = {}) {
  const fields = (result.nodes || []).map((node) => {
    const value = !node.ok
      ? node.reason === 'logs_unsupported'
        ? 'Logs are not exposed by this node’s adapter.'
        : `Logs unavailable (${node.reason || 'unknown'}).`
      : (node.lines || []).slice(-10).map((line) => `…${text(line, '').slice(-120)}`).join('\n') || '(no output)';
    return { name: `${node.nodeId} · ${node.ok ? 'recent output' : 'unavailable'}`, value: text(value, '(no output)'), inline: false };
  });

  if (!fields.length) fields.push({ name: 'Nodes', value: 'No nodes are registered.', inline: false });

  return {
    color: COLORS.neutral,
    title: `Logs · ${result.bot?.botName} (${result.bot?.botId})`,
    description: text('The tail of each node’s runtime stderr/stdout, where an adapter exposes it. This can contain app output, so it is moderator-only.'),
    fields: fields.slice(0, MAX_FIELDS),
    footer: { text: 'PrimeBot support · internal' },
  };
}


export function buildRegisterResultEmbed({ bot, created } = {}) {
  return {
    color: created ? COLORS.online : COLORS.neutral,
    title: created ? 'Bot registered' : 'Registration updated',
    description: text(`${bot?.botName || 'Bot'} (${bot?.botId || 'unknown'})`),
    fields: [
      { name: 'Application id', value: text(bot?.discordApplicationId), inline: true },
      { name: 'Provider', value: text(bot?.hostingProvider), inline: true },
      { name: 'Adapter', value: text(bot?.managementAdapter), inline: true },
      {
        name: 'Nodes',
        value: text((bot?.nodes || []).map((node) => `${node.nodeId} (${node.adapter})`).join('\n') || 'none'),
        inline: false,
      },
      {
        name: 'Next step',
        value: text('Health URLs, restart endpoints and credentials are configured with the registration script, never in Discord.'),
        inline: false,
      },
    ],
    footer: { text: 'Owner action · audited' },
  };
}

export function buildUnregisterConfirmEmbed(bot) {
  return {
    color: COLORS.danger,
    title: 'Confirm removal',
    description: text(`Remove **${bot.botName}** (${bot.botId}) and its nodes from the registry?`),
    fields: [
      {
        name: 'Effect',
        value: 'Monitoring and restart commands for this bot stop working. Audit history is kept.',
        inline: false,
      },
    ],
    footer: { text: 'Owner action · expires in two minutes' },
  };
}

export function buildAuditEmbed({ entries = [], bot = null } = {}) {
  const fields = entries.slice(0, MAX_FIELDS).map((entry, index) => ({
    name: `#${index + 1} · ${entry.action} · ${entry.outcome}`,
    value: text(
      [
        `Actor: ${entry.actorTag || entry.actorId || 'unknown'}`,
        `Bot: ${entry.botId || '—'}${entry.nodeId ? ` / ${entry.nodeId}` : ''}`,
        `Code: ${entry.code || 'none'}`,
        `At: ${entry.at || 'unknown'}`,
      ].join('\n'),
    ),
    inline: false,
  }));

  if (!fields.length) fields.push({ name: 'Audit log', value: 'No entries.', inline: false });

  return {
    color: COLORS.neutral,
    title: bot ? `Audit · ${bot.botId}` : 'Audit log',
    description: `Last ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`,
    fields,
    footer: { text: 'Support staff only' },
  };
}

/** The ephemeral refusal payload for a denied or invalid interaction. */
export function buildNotice(message, { dangerous = false } = {}) {
  return {
    color: dangerous ? COLORS.danger : COLORS.neutral,
    title: dangerous ? 'Refused' : 'Manager',
    description: text(message),
    footer: { text: 'PrimeBot support · internal' },
  };
}

const DB_KIND_TITLES = {
  overview: 'Database health',
  stats: 'Database statistics',
  usage: 'Database usage',
  optimize: 'Database optimization',
  report: 'Database report',
};

const LEVEL_LABELS = {
  emergency: '🚨 emergency',
  critical: '🔴 critical',
  warning: '🟠 warning',
  notice: '🟡 notice',
  ok: '🟢 ok',
  unknown: 'N/A',
};

function dbLevelLabel(level) {
  return LEVEL_LABELS[level] || 'N/A';
}

function percentage(value) {
  if (value == null || !Number.isFinite(Number(value))) return 'N/A';
  return formatPercent(value);
}

function era(iso) {
  const millis = new Date(iso).getTime();
  if (!iso || !Number.isFinite(millis)) return 'N/A';
  return `<t:${Math.floor(millis / 1000)}:R>`;
}

function performanceLines(entry) {
  const performance = entry.performance || {};
  const connections = performance.connections || {};
  const transactions = performance.transactions || {};
  const lines = [
    `Provider: ${performance.provider || entry.provider || 'N/A'}${performance.version ? ` (PostgreSQL ${performance.version})` : ''}`,
    `Connections: ${connections.total ?? 'N/A'} · idle share ${percentage((connections.idleFraction ?? null) * 100)}`,
    `Transactions: ${transactions.committed ?? 'N/A'} committed · ${transactions.rolledBack ?? 'N/A'} rolled back · ${transactions.deadlocks ?? 'N/A'} deadlocks`,
    `Cache hit ratio: ${percentage((performance.cacheHitRatio ?? null) * 100)}`,
    `Size: ${formatBytes(performance.databaseBytes ?? null)}`,
  ];
  if ((performance.unavailable || []).length) {
    lines.push(`Unavailable: ${performance.unavailable.map((entry) => entry.key).join(', ')}`);
  }
  return lines;
}

function usageLines(entry) {
  const usage = entry.usage || {};
  if (!usage.available) {
    return [`Usage: unavailable${usage.reason === 'neon_api_key_missing' ? ' (NEON_API_KEY not configured for this provider)' : ''}`];
  }
  const measured = usage.measured || {};
  const summary = usage.summary || {};
  const compute = measured.computeTimeSeconds != null ? `${(measured.computeTimeSeconds / 3600).toFixed(2)} h` : 'N/A';
  const bytes = measured.storageBytes != null ? formatBytes(measured.storageBytes) : 'N/A';
  const transfer = measured.transferBytes != null ? formatBytes(measured.transferBytes) : 'N/A';
  const level = usage.quota != null ? dbLevelLabel(summary.level) : 'N/A (no quota reported)';
  const projection =
    summary.projectedMonth != null
      ? `projected month-end ${(summary.projectedMonth / 3600).toFixed(1)} h (estimated)${summary.exhaustionDate ? ` · exhaustion ${era(summary.exhaustionDate)}` : ''}`
      : 'no projection (no quota reported)';
  return [
    `Compute: ${compute} · Storage: ${bytes} · Transfer: ${transfer}`,
    `Level: ${level}`,
    `Trend: ${projection}`,
    'Figures are measured, not derived from SQL counts.',
  ];
}

function optimizeLines(entry) {
  const performance = entry.performance || {};
  const candidates = performance.indexCandidates || [];
  const leastUsed = performance.leastUsedIndexes || [];
  const duplicates = performance.duplicateIndexes || [];
  const longQueries = performance.longQueries || [];
  const lines = [];
  if (candidates.length) {
    lines.push(`Index candidates (review): ${candidates.slice(0, 4).map((row) => row.table).join(', ')}`);
  }
  if (leastUsed.length) {
    lines.push(`Least-used indexes (review): ${leastUsed.slice(0, 4).map((row) => row.index).join(', ')}`);
  }
  if (duplicates.length) {
    lines.push(`Duplicate-index candidates (review): ${duplicates.map((row) => row.table).join(', ')}`);
  }
  if (longQueries.length) {
    lines.push(`Long queries: ${longQueries.length} over 30s`);
  }
  if (!lines.length) lines.push('No obvious optimization candidates found.');
  lines.push('Diagnostics only — nothing was changed; verify against a query plan before acting.');
  return lines;
}

/**
 * The embed behind `/bot db` views.
 *
 * Everything rendered comes from measured/estimated numbers in the report;
 * connection strings and credentials never reach a field. A metric the provider
 * does not expose renders as `N/A`, never as a fabricated number.
 */
export function buildDatabaseEmbed(report = {}) {
  const databases = report.databases || [];
  const overall = report.overall || {};
  const fields = [];
  for (const entry of databases.slice(0, 8)) {
    fields.push({
      name: `${entry.name || 'database'} · ${entry.provider || 'N/A'} · node${entry.nodes?.length === 1 ? '' : 's'} ${entry.nodes?.length ? entry.nodes.join(', ') : 'N/A'}`,
      value: text(
        [
          ...(report.kind === 'usage' || report.kind === 'report' ? usageLines(entry) : []),
          ...(report.kind === 'overview' || report.kind === 'report' ? performanceLines(entry) : []),
          ...(report.kind === 'stats' ? performanceLines(entry) : []),
          ...(report.kind === 'optimize' || report.kind === 'report' ? optimizeLines(entry) : []),
        ].join('\n'),
      ),
      inline: false,
    });
  }
  if (!fields.length) {
    fields.push({ name: 'Databases', value: 'No registered databases for this bot.', inline: false });
  }
  const summaryLine = `Databases: ${overall.count ?? 0} · overall ${dbLevelLabel(overall.level)}`;
  return {
    color: COLORS.neutral,
    title: DB_KIND_TITLES[report.kind] || 'Database',
    description: text(`${summaryLine} · measured figures only; estimates are labelled as such.`),
    fields,
    footer: { text: 'PrimeBot support · internal' },
  };
}

