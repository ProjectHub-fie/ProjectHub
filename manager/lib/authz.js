/**
 * Authorization for the support-server manager.
 *
 * This module is the whole security boundary for the commands, and it is
 * deliberately evaluated on *every* interaction rather than when commands are
 * registered. Registering commands in one guild does not stop a slash command
 * from being invoked elsewhere if the registration is ever changed, so the
 * guild, the actor and the per-bot grants are all checked per call.
 *
 * There is no public path: a DM, a different guild, an ordinary PrimeBot user
 * and an unlisted moderator are all refused, with distinct reasons so the audit
 * log can say which.
 *
 * Pure module: no I/O, no imports.
 */

/** Read-only subcommands under `/bot`. A read-only moderator may run these. */
export const READ_COMMANDS = ['list', 'info', 'status', 'stats', 'ping', 'nodes', 'logs', 'db', 'audit'];
/** Operational subcommands: start, restart and reset need an operational grant. */
export const OPERATE_COMMANDS = ['start', 'restart', 'reset'];
export const OWNER_COMMANDS = ['register', 'unregister'];
export const STAFF_COMMANDS = ['audit', ...READ_COMMANDS, ...OPERATE_COMMANDS];
export const MANAGED_COMMANDS = [...OWNER_COMMANDS, ...STAFF_COMMANDS];

/** A subcommand's level: 'read' or 'operate'. Operational needs more than read. */
export function commandLevel(command) {
  return READ_COMMANDS.includes(command) ? 'read' : 'operate';
}

export const DENIAL = {
  GUILD_NOT_CONFIGURED: 'guild_not_configured',
  DM_NOT_ALLOWED: 'dm_not_allowed',
  WRONG_GUILD: 'wrong_guild',
  NO_ACTOR: 'no_actor',
  OWNER_ONLY: 'owner_only',
  NOT_AUTHORIZED: 'not_authorized',
  BOT_NOT_AUTHORIZED: 'bot_not_authorized',
  UNKNOWN_COMMAND: 'unknown_command',
};

const DENIAL_MESSAGES = {
  guild_not_configured: 'This manager is not configured with a support server.',
  dm_not_allowed: 'These commands only work inside the support server.',
  wrong_guild: 'These commands only work inside the support server.',
  no_actor: 'Could not resolve the requesting user.',
  owner_only: 'Only the manager owner can run this command.',
  not_authorized: 'You are not authorized to use this command.',
  bot_not_authorized: 'You are not authorized to manage that bot.',
  unknown_command: 'Unknown manager command.',
};

function allow(via, detail = null) {
  return { allowed: true, reason: null, message: null, via, detail };
}

function deny(reason, detail = null) {
  return { allowed: false, reason, message: DENIAL_MESSAGES[reason] || 'Not authorized.', via: null, detail };
}

export function isSupportGuild(guildId, supportGuildId) {
  // Both must be present: a DM reports no guild, and an unconfigured support
  // guild must fail closed rather than matching a missing value.
  if (!guildId || !supportGuildId) return false;
  return String(guildId) === String(supportGuildId);
}

export function isOwner(userId, config = {}) {
  if (!userId) return false;
  return (config.ownerIds || []).map(String).includes(String(userId));
}

function intersects(left = [], right = []) {
  const values = new Set(right.map(String));
  return left.some((value) => values.has(String(value)));
}

/**
 * Whether the actor holds a grant for this bot at the required level.
 *
 * Grants are additive and level-aware:
 *   - the global staff lists (users and roles) grant read and operate on every
 *     managed bot;
 *   - the global read-only lists grant *read* only — a read-only moderator
 *     cannot start, restart or reset anything;
 *   - a bot's own `authorizedUserIds` / `authorizedRoleIds` grant read and
 *     operate on that bot alone.
 *
 * Ownership is checked before this function is reached.
 */
export function botGrant(bot, { userId, roleIds = [] }, config = {}, level = 'read') {
  if (userId && (config.staffUserIds || []).map(String).includes(String(userId))) return { granted: true, via: 'global_user' };
  if (intersects(roleIds, config.staffRoleIds || [])) return { granted: true, via: 'global_role' };
  if (level === 'read') {
    if (userId && (config.readonlyUserIds || []).map(String).includes(String(userId))) return { granted: true, via: 'readonly_user' };
    if (intersects(roleIds, config.readonlyRoleIds || [])) return { granted: true, via: 'readonly_role' };
  }
  if (bot) {
    if (userId && (bot.authorizedUserIds || []).map(String).includes(String(userId))) return { granted: true, via: 'bot_user' };
    if (intersects(roleIds, bot.authorizedRoleIds || [])) return { granted: true, via: 'bot_role' };
  }
  return { granted: false, via: null };
}

/**
 * The single gate every command handler calls.
 *
 * Order matters: guild first, so a stranger's DM is refused as `dm_not_allowed`
 * before anything about their roles is examined. Owner-only commands are then
 * checked before any staff grant, so a moderator cannot register or remove a
 * bot even if they are authorized to restart it. `level` defaults to the
 * subcommand's own level (`read` for the read-only commands, `operate` for
 * start/restart/reset), so a read-only moderator is always refused an
 * operational command on the server side.
 */
export function authorizeCommand({ command, guildId, userId, roleIds = [], config = {}, bot = null, level = null } = {}) {
  if (!config.supportGuildId) return deny(DENIAL.GUILD_NOT_CONFIGURED);
  if (!guildId) return deny(DENIAL.DM_NOT_ALLOWED);
  if (!isSupportGuild(guildId, config.supportGuildId)) return deny(DENIAL.WRONG_GUILD);
  if (!userId) return deny(DENIAL.NO_ACTOR);

  if (isOwner(userId, config)) return allow('owner');

  if (!MANAGED_COMMANDS.includes(command)) return deny(DENIAL.UNKNOWN_COMMAND);
  if (OWNER_COMMANDS.includes(command)) return deny(DENIAL.OWNER_ONLY);

  const effectiveLevel = level || commandLevel(command);
  const grant = botGrant(bot, { userId, roleIds }, config, effectiveLevel);
  if (grant.granted) return allow(grant.via);

  // An operational command is exactly the one that needs a per-bot grant;
  // saying "not authorized to manage that bot" is more useful there than a
  // generic refusal.
  return deny(bot ? DENIAL.BOT_NOT_AUTHORIZED : DENIAL.NOT_AUTHORIZED);
}

/** Whether an actor may see a bot in `/bot list` and `/bot audit`. */
export function canSeeBot(bot, actor, config) {
  if (isOwner(actor.userId, config)) return true;
  return botGrant(bot, actor, config, 'read').granted;
}

/** Filters a bot list so one grant does not leak another bot. */
export function visibleBots(bots = [], actor = {}, config = {}) {
  if (isOwner(actor.userId, config)) return [...bots];
  return bots.filter((bot) => botGrant(bot, actor, config, 'read').granted);
}

/** Whether an actor may read the audit log for a bot (or globally). */
export function canReadAudit({ guildId, userId, roleIds = [], config = {}, bot = null } = {}) {
  return authorizeCommand({ command: 'audit', guildId, userId, roleIds, config, bot });
}
