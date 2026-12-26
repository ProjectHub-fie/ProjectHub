/**
 * Environment configuration for the support-server manager.
 *
 * Nothing here has a usable default. A default support guild id or owner id
 * would be published in this repository, and a default encryption key would let
 * anyone who read it decrypt stored host credentials. The process refuses to
 * start when any of them is missing, naming exactly which one.
 *
 * The manager's registry, operations, status, confirmations and audit log live
 * in its own `manager_*` tables, but they can sit in the same Postgres cluster
 * as the application: the connection string comes from `MANAGER_DATABASE_URL`
 * when set, otherwise from `DATABASE_URL`. Managers can therefore be run and
 * bots maintained from any host that carries the standard connection string.
 */

export const REQUIRED_VARIABLES = [
  'MANAGER_BOT_TOKEN',
  'SUPPORT_GUILD_ID',
  'MANAGER_DATABASE_URL',
  'MANAGER_ENCRYPTION_KEY',
  'MANAGER_OWNER_IDS',
];

/** Resolves the Postgres connection string: an explicit override wins. */
export function resolveDatabaseUrl(env = process.env) {
  return String(env.MANAGER_DATABASE_URL || '').trim() || String(env.DATABASE_URL || '').trim();
}

/** Splits a comma/space separated id list, keeping only non-empty values. */
export function parseIdList(value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
  return [...new Set(list.map((entry) => String(entry).trim()).filter(Boolean))];
}

function positiveInteger(value, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(amount)));
}

/**
 * Reads the configuration.
 *
 * `ownerIds` are Discord user ids, never usernames: a username can be changed
 * or re-registered by someone else, so it is not an identity.
 */
export function loadManagerConfig(env = process.env) {
  const token = String(env.MANAGER_BOT_TOKEN || '').trim();
  const supportGuildId = String(env.SUPPORT_GUILD_ID || '').trim();
  const databaseUrl = resolveDatabaseUrl(env);
  const databaseSource = String(env.MANAGER_DATABASE_URL || '').trim() ? 'MANAGER_DATABASE_URL' : 'DATABASE_URL';

  return {
    token,
    supportGuildId,
    databaseUrl,
    databaseSource,
    encryptionKey: String(env.MANAGER_ENCRYPTION_KEY || '').trim(),
    ownerIds: parseIdList(env.MANAGER_OWNER_IDS),
    staffUserIds: parseIdList(env.MANAGER_STAFF_USER_IDS),
    staffRoleIds: parseIdList(env.MANAGER_STAFF_ROLE_IDS),
    // Read-only moderators can run /bot list, info, status, stats, ping, nodes,
    // logs and audit; they cannot start, restart or reset.
    readonlyUserIds: parseIdList(env.MANAGER_READONLY_USER_IDS),
    readonlyRoleIds: parseIdList(env.MANAGER_READONLY_ROLE_IDS),
    defaultCooldownSeconds: positiveInteger(env.MANAGER_RESTART_COOLDOWN_SECONDS, 60, { min: 0, max: 86400 }),
    healthTimeoutMs: positiveInteger(env.MANAGER_HEALTH_TIMEOUT_MS, 5000, { min: 500, max: 60000 }),
    recoveryTimeoutMs: positiveInteger(env.MANAGER_RECOVERY_TIMEOUT_MS, 180000, { min: 5000, max: 1800000 }),
    recoveryPollMs: positiveInteger(env.MANAGER_RECOVERY_POLL_MS, 5000, { min: 500, max: 60000 }),
    confirmationTtlMs: positiveInteger(env.MANAGER_CONFIRMATION_TTL_MS, 120000, { min: 15000, max: 900000 }),
    alertChannelId: String(env.MANAGER_ALERT_CHANNEL_ID || '').trim() || null,
    // A status probe of every bot at once would be a burst of requests; the
    // default keeps it sequential-ish without making /status-all crawl.
    statusConcurrency: positiveInteger(env.MANAGER_STATUS_CONCURRENCY, 4, { min: 1, max: 16 }),
  };
}

/** The required variables that are missing, for a clear startup failure. */
export function missingManagerEnvironment(env = process.env) {
  return REQUIRED_VARIABLES.filter((name) => {
    if (name === 'MANAGER_DATABASE_URL') return !resolveDatabaseUrl(env);
    if (name === 'MANAGER_OWNER_IDS') return parseIdList(env[name]).length === 0;
    return !String(env[name] || '').trim();
  });
}

/**
 * A short, non-secret description of where the manager will operate.
 *
 * Safe to print in the boot banner: ids of servers and operators are not
 * credentials, and knowing which support guild is being guarded is the first
 * thing an operator needs when the commands appear in the wrong place.
 */
export function describeManagerConfig(config) {
  return {
    supportGuildId: config.supportGuildId,
    owners: config.ownerIds.length,
    staffUsers: config.staffUserIds.length,
    staffRoles: config.staffRoleIds.length,
    databaseSource: config.databaseSource,
    recoveryTimeoutMs: config.recoveryTimeoutMs,
    defaultCooldownSeconds: config.defaultCooldownSeconds,
  };
}
