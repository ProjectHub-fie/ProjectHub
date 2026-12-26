/**
 * PrimeBot support-server manager.
 *
 * A standalone Discord process, deliberately separate from every managed bot.
 * It holds its own gateway connection, its own database and its own token
 * (`MANAGER_BOT_TOKEN`), so it keeps answering while ProjectHub, PrimeBot or
 * any other managed bot is completely stopped — which is the situation it
 * exists for.
 *
 * It does not import `bot/`, the website, or any managed bot's store. The only
 * shared file is the pure `api/_lib/db-url.js` helper that normalises a
 * connection string, exactly as the ProjectHub bot does.
 *
 * Slash commands are registered against `SUPPORT_GUILD_ID` only. Global
 * commands are explicitly cleared on startup, so a stale global registration
 * from an earlier experiment cannot reappear in every server the application is
 * invited to. Every interaction is re-checked against the support guild and the
 * actor's grants; registration is never the security boundary.
 */
import 'dotenv/config';
import debug from 'debug';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Client, Events, GatewayIntentBits, Routes } from 'discord.js';
import { describeManagerConfig, loadManagerConfig, missingManagerEnvironment } from './lib/config.js';
import { createSecretBox, redactSecrets } from './lib/crypto.js';
import { createPostgresStore } from './lib/store-postgres.js';
import { createAdapterRegistry } from './lib/adapters/index.js';
import { createManagerService } from './lib/service.js';
import { COMMAND_NAMES, commandDefinitions } from './lib/commands.js';
import { createInteractionHandler } from './handlers/interaction.js';

const logBoot = debug('manager:boot');
const logDiscord = debug('manager:discord');
const logCommand = debug('manager:command');

if (process.env.MANAGER_LOG) debug.enable(process.env.MANAGER_LOG);

/** The intents this process needs: guilds and interactions, nothing else. */
export function managerIntents() {
  return [GatewayIntentBits.Guilds];
}

export function createClient() {
  return new Client({ intents: managerIntents() });
}

function databasePassword(url) {
  try {
    return new URL(url).password ? decodeURIComponent(new URL(url).password) : '';
  } catch {
    return '';
  }
}

// A Discord token is three base64url parts joined by dots. Matching the shape as
// well as the configured value covers a token that arrives under a name this
// process never read, and `_censoredToken` (the form discord.js prints itself).
const TOKEN_SHAPE = /[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_*-]{10,}/g;

function scrubSecrets(text, secrets) {
  return redactSecrets(String(text ?? ''), secrets).replace(TOKEN_SHAPE, '[token redacted]');
}

/**
 * Keeps the manager token and encryption key out of anything printed, including
 * a stack trace from discord.js. Node credentials are never logged by the
 * adapters, so they do not need to be in this list.
 */
export function guardConsole(secrets = []) {
  const values = secrets.filter(Boolean);
  for (const method of ['log', 'warn', 'error', 'info', 'debug']) {
    const original = console[method].bind(console);
    console[method] = (...args) =>
      original(...args.map((arg) => (typeof arg === 'string' ? scrubSecrets(arg, values) : arg)));
  }
}

/**
 * Registers the commands in the support guild and clears any global ones.
 *
 * Two separate calls on purpose: the guild PUT is what makes `/bot`
 * available, and the global PUT of an empty array is what removes a command
 * that a previous deploy might have published everywhere.
 */
export async function registerCommands(client, config) {
  const applicationId = client.user?.id || client.application?.id;
  if (!applicationId) throw new Error('client has no application id');

  try {
    await client.rest.put(Routes.applicationCommands(applicationId), { body: [] });
  } catch (error) {
    // Do not let a stale global registration stop the guild commands from being
    // installed: the interaction gate still refuses every other guild and DM.
    console.error('[manager] could not clear global commands:', error?.message || 'unknown error');
  }
  await client.rest.put(Routes.applicationGuildCommands(applicationId, config.supportGuildId), {
    body: commandDefinitions(),
  });

  console.log(
    `[manager] registered ${COMMAND_NAMES.length} commands in support guild ${config.supportGuildId}; global commands cleared`,
  );
}

function describeCapabilities(service) {
  for (const capability of service.capabilities()) {
    const status = capability.graceful || capability.external ? 'restart' : 'monitor-only';
    console.log(`[manager] adapter ${capability.id}: ${status}${capability.reason ? ` (${capability.reason})` : ''}`);
  }
}

/** Boots the manager. Returns the assembled process for tests and shutdown. */
export async function main(env = process.env) {
  const missing = missingManagerEnvironment(env);
  if (missing.length) {
    console.error(`[manager] missing required environment variable(s): ${missing.join(', ')}`);
    process.exitCode = 1;
    return null;
  }

  const config = loadManagerConfig(env);
  guardConsole([config.token, config.encryptionKey, databasePassword(config.databaseUrl)]);

  const configSummary = describeManagerConfig(config);
  console.log('[manager] ---- startup ----');
  console.log('[manager] support guild:', configSummary.supportGuildId);
  console.log(
    `[manager] owners: ${config.ownerIds.length}, global staff users: ${config.staffUserIds.length}, global staff roles: ${config.staffRoleIds.length}`,
  );
  console.log(`[manager] manager tables resolve via: ${configSummary.databaseSource}`);

  const secretBox = createSecretBox(config.encryptionKey);
  const store = createPostgresStore({ databaseUrl: config.databaseUrl, secretBox });
  await store.ensureSchema();

  const adapters = createAdapterRegistry();
  const service = createManagerService({
    store,
    adapters,
    config,
    sleep: (ms) => new Promise((done) => setTimeout(done, Math.max(0, Number(ms) || 0))),
    fetchImpl: globalThis.fetch,
  });
  describeCapabilities(service);

  const client = createClient();
  const printSecrets = [config.token, config.encryptionKey, databasePassword(config.databaseUrl)];
  // `debug` writes to stderr itself, so it does not pass through the console
  // guard above; scrub its messages explicitly.
  client.on(Events.Debug, (message) => logDiscord('%s', scrubSecrets(message, printSecrets)));
  client.on(Events.Warn, (message) => logDiscord('warning: %s', scrubSecrets(message, printSecrets)));
  client.on(Events.Error, (error) => console.error('[manager] gateway error:', error?.message || 'unknown error'));
  client.on(Events.InteractionCreate, createInteractionHandler({ service, config, logger: console }));

  client.once(Events.ClientReady, async (ready) => {
    console.log(`[manager] signed in as ${ready.user.tag} (${ready.user.id})`);
    const guild = ready.guilds.cache.get(config.supportGuildId);
    if (!guild) {
      console.error(
        `[manager] the manager bot is not a member of support guild ${config.supportGuildId}; commands will not appear until it is invited`,
      );
    } else {
      console.log(`[manager] support guild resolved: ${guild.name}`);
    }

    try {
      await registerCommands(ready, config);
    } catch (error) {
      console.error('[manager] command registration failed:', error?.message || 'unknown error');
    }
    logBoot('ready');
  });

  console.log('[manager] connecting to Discord...');
  await client.login(config.token);
  console.log('[manager] login resolved');

  return { client, service, store, config, adapters };
}

const invokedFile = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedFile === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('[manager] fatal:', error?.message || error);
    process.exit(1);
  });
}
