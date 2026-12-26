/**
 * Slash command definitions and component ids.
 *
 * These are the raw application-command objects, not `SlashCommandBuilder`
 * instances, so the definitions are importable by the tests without discord.js
 * and the guild-only flags are visible in one place. `dm_permission: false` and
 * `contexts: [0]` (GUILD) are a second layer behind the per-interaction guild
 * check: even if someone re-registered the command elsewhere, Discord would not
 * offer it in a DM.
 *
 * Registration itself is always against `SUPPORT_GUILD_ID` only
 * (`Routes.applicationGuildCommands`). Nothing here is ever registered globally.
 */

export const EPHEMERAL = 64;

export const COMMAND_NAMES = ['restart', 'status', 'status-all', 'register-bot', 'unregister-bot', 'audit'];

const GUILD_ONLY = {
  dm_permission: false,
  contexts: [0],
  default_member_permissions: null,
};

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

export function commandDefinitions() {
  return [
    {
      ...GUILD_ONLY,
      name: 'restart',
      description: 'Restart a managed bot node, or every node sequentially.',
      options: [
        stringOption('bot', 'Registered bot id', { required: true, autocomplete: true, maxLength: 32 }),
        stringOption('node', 'Node id, or "all"', { required: true, autocomplete: true, maxLength: 32 }),
        stringOption('reason', 'Why this restart is needed (audited)', { maxLength: 200 }),
      ],
    },
    {
      ...GUILD_ONLY,
      name: 'status',
      description: 'Show the health of one managed bot and its nodes.',
      options: [stringOption('bot', 'Registered bot id', { required: true, autocomplete: true, maxLength: 32 })],
    },
    {
      ...GUILD_ONLY,
      name: 'status-all',
      description: 'Show the health of every bot you are authorized to manage.',
      options: [],
    },
    {
      ...GUILD_ONLY,
      name: 'register-bot',
      description: 'Register or update a managed bot (owner only).',
      options: [
        stringOption('bot_id', 'Stable slug, e.g. primebot', { required: true, maxLength: 32 }),
        stringOption('bot_name', 'Display name', { required: true, maxLength: 80 }),
        stringOption('discord_application_id', 'Discord application id', { required: true, maxLength: 20 }),
        stringOption('hosting_provider', 'Hosting provider slug, e.g. wispbyte', { required: true, maxLength: 40 }),
        stringOption('management_adapter', 'Adapter id, e.g. docker-engine', { required: true, maxLength: 32 }),
        stringOption('nodes', 'Comma-separated node ids, e.g. sn1,sn2,sn3', { maxLength: 200 }),
        stringOption('authorized_roles', 'Comma-separated role ids allowed to restart this bot', { maxLength: 500 }),
        stringOption('authorized_users', 'Comma-separated user ids allowed to restart this bot', { maxLength: 500 }),
        integerOption('cooldown_seconds', 'Minimum seconds between restarts', { min: 0, max: 86400 }),
      ],
    },
    {
      ...GUILD_ONLY,
      name: 'unregister-bot',
      description: 'Remove a managed bot and its nodes (owner only).',
      options: [stringOption('bot_id', 'Registered bot id', { required: true, autocomplete: true, maxLength: 32 })],
    },
    {
      ...GUILD_ONLY,
      name: 'audit',
      description: 'Show recent restart and registry audit entries (support staff only).',
      options: [
        stringOption('bot', 'Filter to one bot', { autocomplete: true, maxLength: 32 }),
        integerOption('limit', 'How many entries', { min: 1, max: 50 }),
      ],
    },
  ];
}

export const COMPONENT_KIND = {
  RESTART: 'restart',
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
  return [
    {
      type: 1,
      components: [
        { type: 2, style: 4, label: kind === COMPONENT_KIND.UNREGISTER ? 'Remove bot' : 'Confirm restart', custom_id: `mgr:${kind}:confirm:${jti}`, disabled },
        { type: 2, style: 2, label: 'Cancel', custom_id: `mgr:${kind}:cancel:${jti}`, disabled },
      ],
    },
  ];
}

export function parseButtonId(customId) {
  const parts = String(customId || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'mgr') return null;
  const [, kind, decision, jti] = parts;
  if (![COMPONENT_KIND.RESTART, COMPONENT_KIND.UNREGISTER].includes(kind)) return null;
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

/** Reads an option from a chat-input interaction without discord.js types. */
export function optionValue(interaction, name) {
  return interaction?.options?.get?.(name) ?? null;
}
