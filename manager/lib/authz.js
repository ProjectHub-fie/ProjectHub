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

export const OWNER_COMMANDS = ['register-bot', 'unregister-bot'];
export const STAFF_COMMANDS = ['restart', 'status', 'status-all', 'audit'];
export const MANAGED_COMMANDS = [...OWNER_COMMANDS, ...STAFF_COMMANDS];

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
 * Whether the actor holds a grant for this bot.
 *
 * Grants are additive: the global staff list (users and roles) applies to every
 * managed bot, and the bot's own lists apply to that bot alone. Owners pass
 * everything, but ownership is checked before this function is reached.
 */
export function botGrant(bot, { userId, roleIds = [] }, config = {}) {
  if (userId && (config.staffUserIds || []).map(String).includes(String(userId))) return { granted: true, via: 'global_user' };
  if (intersects(roleIds, config.staffRoleIds || [])) return { granted: true, via: 'global_role' };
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
 * bot even if they are authorized to restart it.
 */
export function authorizeCommand({ command, guildId, userId, roleIds = [], config = {}, bot = null } = {}) {
  if (!config.supportGuildId) return deny(DENIAL.GUILD_NOT_CONFIGURED);
  if (!guildId) return deny(DENIAL.DM_NOT_ALLOWED);
  if (!isSupportGuild(guildId, config.supportGuildId)) return deny(DENIAL.WRONG_GUILD);
  if (!userId) return deny(DENIAL.NO_ACTOR);

  if (isOwner(userId, config)) return allow('owner');

  if (!MANAGED_COMMANDS.includes(command)) return deny(DENIAL.UNKNOWN_COMMAND);
  if (OWNER_COMMANDS.includes(command)) return deny(DENIAL.OWNER_ONLY);

  const grant = botGrant(bot, { userId, roleIds }, config);
  if (grant.granted) return allow(grant.via);

  // A restart is the operation that needs a per-bot grant; saying "not
  // authorized to manage that bot" is more useful there than a generic refusal.
  return deny(bot ? DENIAL.BOT_NOT_AUTHORIZED : DENIAL.NOT_AUTHORIZED);
}

/** Whether an actor may see a bot in `/status-all` and `/audit`. */
export function canSeeBot(bot, actor, config) {
  if (isOwner(actor.userId, config)) return true;
  return botGrant(bot, actor, config).granted;
}

/** Filters a bot list for a staff member, so one grant does not leak another bot. */
export function visibleBots(bots = [], actor = {}, config = {}) {
  if (isOwner(actor.userId, config)) return [...bots];
  return bots.filter((bot) => botGrant(bot, actor, config).granted);
}

/** Whether an actor may read the audit log for a bot (or globally). */
export function canReadAudit({ guildId, userId, roleIds = [], config = {}, bot = null } = {}) {
  return authorizeCommand({ command: 'audit', guildId, userId, roleIds, config, bot });
}
