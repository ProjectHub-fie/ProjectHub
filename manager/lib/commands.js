/**
 * Slash command definitions and component ids.
 *
 * The moderator center exposes exactly one command — `/bot` — with subcommands.
 * These are the raw application-command objects, not `SlashCommandBuilder`
 * instances, so the definitions are importable by the tests without discord.js
 * and the guild-only flags are visible in one place. `dm_permission: false` and
 * `contexts: [0]` (GUILD) are a second layer behind the per-interaction guild
 * check: even if someone re-registered the command elsewhere, Discord would not
 * offer it in a DM.
 *
 * Registration itself is always against `SUPPORT_GUILD_ID` only
 * (`Routes.applicationGuildCommands`). Nothing here is ever registered globally.
 *
 * Options are named `bot-name` / `node-name` and autocomplete from the
 * registered registry. Autocomplete is a convenience, never a security
 * boundary: the service re-validates every bot/node combination on the backend.
 */

export const EPHEMERAL = 64;

export const COMMAND_NAME = 'bot';
export const COMMAND_NAMES = [COMMAND_NAME];

/** Read-only subcommands: any moderator may run them once authorized. */
export const READ_SUBCOMMANDS = ['list', 'info', 'status', 'stats', 'ping', 'nodes', 'logs', 'db'];
/** Operational subcommands: require an operational (not just read-only) grant. */
export const OPERATE_SUBCOMMANDS = ['start', 'restart', 'reset'];
/** Owner-only subcommands. */
export const OWNER_SUBCOMMANDS = ['register', 'unregister'];

export const SUBCOMMANDS = [
  ...READ_SUBCOMMANDS,
  ...OPERATE_SUBCOMMANDS,
  'audit',
  ...OWNER_SUBCOMMANDS,
];

const GUILD_ONLY = {
  dm_permission: false,
  contexts: [0],
  default_member_permissions: null,
};

const SUBCOMMAND = { type: 1 };
const SUBCOMMAND_GROUP = { type: 2 };

function stringOption(name, description, { required = false, autocomplete = false, maxLength = null } = {}) {
  const option = { type: 3, name, description, required };
  if (autocomplete) option.autocomplete = true;
  if (maxLength) option.max_length = maxLength;
  return option;
}

function integerOption(name, description, { required = false, min = null, max = null } = {}) {
  const option = { type: 4, name, description, required };
  if (min != null) option.min_value = min;
  if (max != null) option.max_value = max;
  return option;
}

export function botNameOption({ required = false, autocomplete = true } = {}) {
  return stringOption('bot-name', 'Registered ProjectHub bot, e.g. primebot', { required, autocomplete, maxLength: 32 });
}

export function nodeNameOption({ required = true, autocomplete = true } = {}) {
  return stringOption('node-name', 'Node assigned to the selected bot, e.g. sn1', { required, autocomplete, maxLength: 32 });
}

export function commandDefinitions() {
  return [
    {
      ...GUILD_ONLY,
      name: COMMAND_NAME,
      description: 'ProjectHub bot moderator center: monitor and manage registered ProjectHub bots.',
      options: [
        { ...SUBCOMMAND, name: 'list', description: 'List registered ProjectHub bots and their current status.', options: [] },
        { ...SUBCOMMAND, name: 'info', description: 'Bot details, assigned nodes, runtime and configuration.', options: [botNameOption({ required: true })] },
        { ...SUBCOMMAND, name: 'status', description: 'Current online/offline state and health per node.', options: [botNameOption({ required: true })] },
        { ...SUBCOMMAND, name: 'stats', description: 'Runtime and performance statistics (CPU, RAM, uptime, connectivity).', options: [botNameOption({ required: true })] },
        { ...SUBCOMMAND, name: 'ping', description: 'Check controller connectivity and latency.', options: [botNameOption({ required: true })] },
        { ...SUBCOMMAND, name: 'nodes', description: 'The selected bot’s nodes and their individual statuses.', options: [botNameOption({ required: true })] },
        { ...SUBCOMMAND, name: 'logs', description: 'Recent runtime errors and operational logs.', options: [botNameOption({ required: true }), integerOption('limit', 'How many log lines', { min: 1, max: 50 })] },
        {
          ...SUBCOMMAND_GROUP,
          name: 'db',
          description: 'Database health, usage and optimization across the bot’s registered databases.',
          options: [
            { ...SUBCOMMAND, name: 'overview', description: 'Database health across the bot’s registered databases.', options: [botNameOption({ required: true })] },
            { ...SUBCOMMAND, name: 'stats', description: 'Database performance statistics.', options: [botNameOption({ required: true })] },
            { ...SUBCOMMAND, name: 'usage', description: 'Monthly usage and quota projection.', options: [botNameOption({ required: true })] },
            { ...SUBCOMMAND, name: 'optimize', description: 'Non-destructive optimization diagnostics (audited).', options: [botNameOption({ required: true })] },
            { ...SUBCOMMAND, name: 'report', description: 'Full database usage and optimization report (audited).', options: [botNameOption({ required: true })] },
          ],
        },
        { ...SUBCOMMAND, name: 'start', description: 'Start one offline node through its hosting controller.', options: [botNameOption({ required: true }), nodeNameOption()] },
        { ...SUBCOMMAND, name: 'restart', description: 'Restart exactly one node of one bot.', options: [botNameOption({ required: true }), nodeNameOption(), stringOption('reason', 'Why (audited)', { maxLength: 200 })] },
        { ...SUBCOMMAND, name: 'reset', description: 'Controlled recovery/reset of one node (confirmation required).', options: [botNameOption({ required: true }), nodeNameOption(), stringOption('reason', 'Why (audited)', { maxLength: 200 })] },
        { ...SUBCOMMAND, name: 'audit', description: 'Recent operations and audit history.', options: [botNameOption({ required: false, autocomplete: true }), integerOption('limit', 'How many entries', { min: 1, max: 50 })] },
        { ...SUBCOMMAND, name: 'register', description: 'Register or update a managed bot (owner only).', options: [
          stringOption('bot-name', 'Stable slug, e.g. primebot', { required: true, maxLength: 32 }),
          stringOption('bot_name', 'Display name', { required: true, maxLength: 80 }),
          stringOption('discord_application_id', 'Discord application id', { required: true, maxLength: 20 }),
          stringOption('hosting_provider', 'Provider slug, e.g. docker', { required: true, maxLength: 40 }),
          stringOption('management_adapter', 'Adapter id, e.g. docker-engine', { required: true, maxLength: 32 }),
          stringOption('nodes', 'Comma-separated node ids, e.g. sn1,sn2,sn3', { maxLength: 200 }),
          stringOption('authorized_roles', 'Role ids allowed to manage this bot', { maxLength: 500 }),
          stringOption('authorized_users', 'User ids allowed to manage this bot', { maxLength: 500 }),
          integerOption('cooldown_seconds', 'Minimum seconds between operations', { min: 0, max: 86400 }),
        ] },
        { ...SUBCOMMAND, name: 'unregister', description: 'Remove a managed bot and its nodes (owner only).', options: [botNameOption({ required: true, autocomplete: true })] },
      ],
    },
  ];
}

export const COMPONENT_KIND = {
  RESTART: 'restart',
  RESET: 'reset',
  UNREGISTER: 'unregister',
};

/**
 * Component ids.
 *
 * Only a confirmation id travels in the custom id. The bot, node, actor and
 * guild are read back from the database when the button is pressed, so the
 * button is not a signed capability that could be edited into another target.
 */
export function buildConfirmComponents(kind, jti, { disabled = false } = {}) {
  const label = kind === COMPONENT_KIND.UNREGISTER ? 'Remove bot' : kind === COMPONENT_KIND.RESET ? 'Confirm reset' : 'Confirm restart';
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 4, label, custom_id: `mgr:${kind}:confirm:${jti}`, disabled },
        { type: 2, style: 2, label: 'Cancel', custom_id: `mgr:${kind}:cancel:${jti}`, disabled },
      ],
    },
  ];
}

export function parseButtonId(customId) {
  const parts = String(customId || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'mgr') return null;
  const [, kind, decision, jti] = parts;
  if (![COMPONENT_KIND.RESTART, COMPONENT_KIND.RESET, COMPONENT_KIND.UNREGISTER].includes(kind)) return null;
  if (!['confirm', 'cancel'].includes(decision)) return null;
  if (!jti || jti.length > 80) return null;
  return { kind, decision, jti };
}

/** Splits `sn1, sn2` into node registrations, preserving order. */
export function parseNodeList(value) {
  const list = String(value ?? '')
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(list)].map((nodeId) => ({ nodeId }));
}

/** The subcommand name of an interaction, without discord.js types. */
export function subcommandOf(interaction) {
  return interaction?.options?.getSubcommand?.() ?? null;
}

/** The subcommand group of an interaction (e.g. `db` for `/bot db stats`). */
export function subcommandGroupOf(interaction) {
  return interaction?.options?.getSubcommandGroup?.() ?? null;
}

/** Reads an option from a chat-input interaction without discord.js types. */
export function optionValue(interaction, name) {
  return interaction?.options?.get?.(name) ?? null;
}
