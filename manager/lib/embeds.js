/**
 * Embed shapes for the support-server manager.
 *
 * Pure functions, so the tests can assert that a reply never contains
 * `undefined`, `null` or `NaN`, and that no credential, URL or secret ever
 * reaches a field. Every value rendered here comes from `publicBotView` or a
 * controller result, never from a stored record.
 */
import { NODE_STATE_LABELS, formatDuration } from './health.js';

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

export function buildRestartPreviewEmbed({ bot, nodeId, nodes = [] } = {}) {
  const target = nodeId === 'all' ? `all ${nodes.length} node(s) sequentially` : nodeId;
  const detail = nodes
    .map((node) => {
      const monitored = node.config?.healthUrl ? 'monitored' : 'no health URL';
      const identity = node.config?.expectedApplicationId || node.config?.expectedBotId ? 'identity checked' : 'identity unchecked';
      return `• ${node.nodeId} — ${node.adapter || bot.managementAdapter} · ${monitored} · ${identity}`;
    })
    .join('\n');

  return {
    color: COLORS.neutral,
    title: 'Confirm restart',
    description: text(`Restart **${bot.botName}** (${bot.botId}) → **${target}**?`),
    fields: [
      { name: 'Nodes', value: text(detail || 'none'), inline: false },
      {
        name: 'What happens',
        value: text(
          nodeId === 'all'
            ? 'Nodes are restarted one at a time. The next node is only restarted after the previous one is verified online, so the remaining shards stay available.'
            : 'The manager probes the node first. A reachable process is asked to restart itself; a stopped node is restarted only through a hosting adapter that supports external restart.',
        ),
        inline: false,
      },
    ],
    footer: { text: 'Expires in two minutes · only you can confirm' },
  };
}

export function buildRestartResultEmbed(result = {}) {
  const nodes = result.nodeResults || (result.nodeId ? [result] : []);
  const fields = nodes.map((node) => ({
    name: `${node.nodeId || 'node'} · ${node.ok ? 'restarted' : 'failed'}`,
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
    title: result.ok ? 'Restart complete' : 'Restart failed',
    description: text(result.message || 'No result message.'),
    fields: fields.slice(0, MAX_FIELDS),
    footer: { text: 'Recorded in the audit log' },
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
    description: text(message || 'Nothing to do.'),
    footer: { text: 'PrimeBot support · internal' },
  };
}
