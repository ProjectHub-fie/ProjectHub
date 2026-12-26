/**
 * Command surface, embed safety and the independence contract.
 *
 * Three properties are pinned here:
 *   - the commands are guild-only and registered against one guild, never
 *     globally;
 *   - no embed can leak a credential, a URL or an `undefined`;
 *   - the manager imports no managed bot and touches no application table
 *     (only `config.js` resolves the connection string, which may come from
 *     `DATABASE_URL`), and no project dependency, so a stopped ProjectHub
 *     cannot stop it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const source = (relative) => readFileSync(resolve(root, relative), 'utf8');

const {
  commandDefinitions,
  COMMAND_NAME,
  COMMAND_NAMES,
  SUBCOMMANDS,
  READ_SUBCOMMANDS,
  OPERATE_SUBCOMMANDS,
  OWNER_SUBCOMMANDS,
  buildConfirmComponents,
  parseButtonId,
  parseNodeList,
  subcommandOf,
  COMPONENT_KIND,
} = await import('../manager/lib/commands.js');
const {
  buildStatusEmbed,
  buildStatusAllEmbed,
  buildRestartPreviewEmbed,
  buildRestartResultEmbed,
  buildOperationResultEmbed,
  buildOperationPreviewEmbed,
  buildBotInfoEmbed,
  buildStatsEmbed,
  buildPingEmbed,
  buildNodesEmbed,
  buildLogsEmbed,
  buildAuditEmbed,
  buildNotice,
} = await import('../manager/lib/embeds.js');

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'node_modules') walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

function assertCleanEmbed(embed, label) {
  const serialized = JSON.stringify(embed);
  for (const forbidden of ['undefined', 'null', 'NaN', 'secret-', 'http://', 'https://']) {
    assert.equal(serialized.includes(forbidden), false, `${label} contains ${forbidden}: ${serialized}`);
  }
}

test('one `/bot` command carries every subcommand, all guild-only', () => {
  const definitions = commandDefinitions();
  assert.deepEqual(definitions.map((entry) => entry.name), [...COMMAND_NAMES]);
  assert.equal(COMMAND_NAME, 'bot', 'the moderator center uses /bot as its only command prefix');

  const botCommand = definitions[0];
  assert.equal(botCommand.dm_permission, false, 'must not work in DMs');
  assert.deepEqual(botCommand.contexts, [0], 'must be a guild command');
  assert.equal(botCommand.default_member_permissions, null);
  assert.ok(botCommand.description);

  const subcommandNames = botCommand.options.map((option) => option.name);
  assert.deepEqual(subcommandNames, SUBCOMMANDS);
  for (const option of botCommand.options) {
    assert.ok([1, 2].includes(option.type), `${option.name} must be a subcommand or subcommand group`);
    assert.ok(option.description);
  }

  // The operational commands carry exactly one bot and one node, both
  // autocompleted, so one invocation can never touch every node.
  for (const name of OPERATE_SUBCOMMANDS) {
    const sub = botCommand.options.find((option) => option.name === name);
    const optionNames = sub.options.map((option) => option.name);
    assert.ok(optionNames.includes('bot-name'), `${name} must require bot-name`);
    assert.ok(optionNames.includes('node-name'), `${name} must require node-name`);
    assert.equal(sub.options.find((option) => option.name === 'bot-name').autocomplete, true);
    assert.equal(sub.options.find((option) => option.name === 'node-name').autocomplete, true);
    assert.equal(sub.options.find((option) => option.name === 'node-name').required, true);
  }

  for (const name of READ_SUBCOMMANDS) {
    const sub = botCommand.options.find((option) => option.name === name);
    if (name === 'list') continue;
    if (name === 'db') {
      // The `db` entry is a subcommand group; every view still autocompletes
      // bot-name from the registry.
      for (const view of ['overview', 'stats', 'usage', 'optimize', 'report']) {
        const nested = sub.options.find((option) => option.name === view);
        assert.ok(nested, `db.${view} exists`);
        assert.equal(nested.type, 1, `db.${view} must be a subcommand`);
        assert.equal(nested.options.find((option) => option.name === 'bot-name').autocomplete, true, `db.${view} bot-name`);
      }
      continue;
    }
    assert.equal(sub.options.find((option) => option.name === 'bot-name').autocomplete, true, name);
  }

  assert.deepEqual(OWNER_SUBCOMMANDS, ['register', 'unregister']);
  assert.ok(SUBCOMMANDS.includes('audit'));
});

test('registration is guild-scoped and clears any global command', () => {
  const index = source('manager/index.js');
  assert.match(index, /Routes\.applicationGuildCommands\(applicationId, config\.supportGuildId\)/);
  assert.match(index, /Routes\.applicationCommands\(applicationId\), \{ body: \[\] \}/);
  assert.doesNotMatch(index, /applicationCommands\([^)]*commandDefinitions/);
  assert.match(index, /SUPPORT_GUILD_ID/);
});

test('the support guild, owner list and encryption key have no default', async () => {
  const { loadManagerConfig, missingManagerEnvironment } = await import('../manager/lib/config.js');
  const environment = {
    MANAGER_BOT_TOKEN: 'token',
    MANAGER_DATABASE_URL: 'postgres://manager.example/db',
    MANAGER_ENCRYPTION_KEY: 'key',
    MANAGER_OWNER_IDS: '333333333333333333',
  };

  assert.deepEqual(missingManagerEnvironment(environment), ['SUPPORT_GUILD_ID']);
  assert.equal(loadManagerConfig(environment).supportGuildId, '');

  const configured = loadManagerConfig({ ...environment, SUPPORT_GUILD_ID: '111111111111111111' });
  assert.equal(configured.supportGuildId, '111111111111111111');
  assert.deepEqual(missingManagerEnvironment({ ...environment, SUPPORT_GUILD_ID: '111111111111111111' }), []);

  const withoutKey = { ...environment, SUPPORT_GUILD_ID: '111111111111111111' };
  delete withoutKey.MANAGER_ENCRYPTION_KEY;
  assert.deepEqual(missingManagerEnvironment(withoutKey), ['MANAGER_ENCRYPTION_KEY']);
});

test('no database URL at all is refused, but DATABASE_URL alone is enough', async () => {
  const { loadManagerConfig, missingManagerEnvironment } = await import('../manager/lib/config.js');
  const base = {
    MANAGER_BOT_TOKEN: 'token',
    SUPPORT_GUILD_ID: '111111111111111111',
    MANAGER_ENCRYPTION_KEY: 'key',
    MANAGER_OWNER_IDS: '333333333333333333',
  };

  assert.deepEqual(missingManagerEnvironment(base), ['MANAGER_DATABASE_URL']);

  const fromApp = loadManagerConfig({ ...base, DATABASE_URL: 'postgres://app.example/db' });
  assert.equal(fromApp.databaseUrl, 'postgres://app.example/db');
  assert.equal(fromApp.databaseSource, 'DATABASE_URL');
  assert.deepEqual(missingManagerEnvironment({ ...base, DATABASE_URL: 'postgres://app.example/db' }), []);

  const override = loadManagerConfig({
    ...base,
    DATABASE_URL: 'postgres://app.example/db',
    MANAGER_DATABASE_URL: 'postgres://dedicated.example/db',
  });
  assert.equal(override.databaseUrl, 'postgres://dedicated.example/db');
  assert.equal(override.databaseSource, 'MANAGER_DATABASE_URL');
});

test('button ids carry only a confirmation id and round-trip', () => {
  const rows = buildConfirmComponents(COMPONENT_KIND.RESTART, 'abc-123');
  const customIds = rows[0].components.map((component) => component.custom_id);
  assert.deepEqual(customIds, ['mgr:restart:confirm:abc-123', 'mgr:restart:cancel:abc-123']);
  assert.deepEqual(parseButtonId(customIds[0]), { kind: 'restart', decision: 'confirm', jti: 'abc-123' });
  assert.equal(parseButtonId('mgr:restart:maybe:abc'), null);
  assert.equal(parseButtonId('mgr:shutdown:confirm:abc'), null);
  assert.equal(parseButtonId('random'), null);
  assert.deepEqual(parseNodeList(' sn1, sn2,sn1 ').map((node) => node.nodeId), ['sn1', 'sn2']);
});

test('status and audit embeds are clean and show the failure layer, not a secret', () => {
  const status = buildStatusEmbed({
    bot: { botId: 'primebot', botName: 'PrimeBot', hostingProvider: 'docker', managementAdapter: 'docker-engine' },
    summary: '1 online · 1 stopped',
    nodes: [
      { nodeId: 'sn1', adapter: 'docker-engine', state: 'online', layer: 'none', detail: 'ok', identityVerified: true, identityState: 'match', uptimeMs: 90_000, checkedAt: '2026-01-01T00:00:00.000Z', lastOnlineAt: '2026-01-01T00:00:00.000Z' },
      { nodeId: 'sn2', adapter: 'wispbyte', state: 'stopped', layer: 'container', detail: 'container_exited', identityVerified: false, identityState: 'unknown', uptimeMs: null },
    ],
  });
  assertCleanEmbed(status, 'status embed');
  assert.match(JSON.stringify(status), /stopped/);
  assert.match(JSON.stringify(status), /container/);
  assert.match(JSON.stringify(status), /<t:\d+:R>/, 'status shows relative check timestamps');

  const audit = buildAuditEmbed({
    entries: [
      { action: 'restart', outcome: 'succeeded', actorTag: 'staff#0001', botId: 'primebot', nodeId: 'sn1', code: 'restarted', at: '2026-01-01T00:00:00.000Z' },
      { action: 'restart', outcome: 'denied', actorTag: 'stranger#0001', botId: 'primebot', code: 'not_authorized', at: '2026-01-01T00:00:00.000Z' },
    ],
  });
  assertCleanEmbed(audit, 'audit embed');
  assert.match(JSON.stringify(audit), /denied/);
});

test('restart embeds never render an undefined node or a credential', () => {
  const preview = buildRestartPreviewEmbed({
    bot: { botId: 'primebot', botName: 'PrimeBot', managementAdapter: 'docker-engine' },
    nodeId: 'all',
    nodes: [
      { nodeId: 'sn1', adapter: 'docker-engine', config: { healthUrl: 'https://sn1.example/health', expectedApplicationId: '123456789012345678' } },
      { nodeId: 'sn2', adapter: 'wispbyte', config: {} },
    ],
  });
  assertCleanEmbed(preview, 'preview embed');

  const failed = buildRestartResultEmbed({ ok: false, code: 'external_restart_unavailable', message: 'No external restart is configured.' });
  assertCleanEmbed(failed, 'failed restart embed');
  assert.match(JSON.stringify(failed), /external_restart_unavailable/);

  assertCleanEmbed(buildStatusAllEmbed({ entries: [] }), 'empty status-all embed');
  assertCleanEmbed(buildNotice('Nothing to do.'), 'notice embed');
});

test('the public bot help menu is unchanged', () => {
  const messageCreate = source('bot/events/messageCreate.js');
  const helpBlock = messageCreate.slice(messageCreate.indexOf("case 'help'"), messageCreate.indexOf('default:'));
  assert.doesNotMatch(helpBlock, /restart|status-all|register-bot|unregister-bot|manager/i);
});

test('the manager imports no managed bot and owns every table it touches', () => {
  const files = walk(resolve(root, 'manager')).filter((file) => file.endsWith('.js') || file.endsWith('.mjs'));
  assert.ok(files.length > 10);

  const appTables = /\b(?:admin_credentials|mail_messages|mail_threads|mail_attachments|mail_drafts|mail_templates|mail_signatures|mail_notifications|mail_audit_log|push_subscriptions|project_requests|verified_projects|drizzle)\b/;
  for (const file of files) {
    const relative = file.slice(root.length + 1).split('\\').join('/');
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /from\s+['"][^'"]*\bbot\//, `${relative} imports a managed bot`);
    // The connection string may come from DATABASE_URL, but only config.js is
    // allowed to resolve it; the rest of the manager must stay decoupled.
    if (!relative.endsWith('lib/config.js')) {
      assert.doesNotMatch(text, /process\.env\.(?:MANAGER_)?DATABASE_URL/, `${relative} reads a database URL`);
      assert.doesNotMatch(text, /from\s+['"][^'"]*\bapi\/(?!_lib\/db-url\.js)/, `${relative} imports from the website`);
    }
    assert.doesNotMatch(text, appTables, `${relative} references an application table`);

    const apiImports = [...text.matchAll(/from\s+'(?:\.\.\/)+api\/([^']+)'/g)].map((match) => match[1]);
    for (const imported of apiImports) {
      assert.equal(imported, '_lib/db-url.js', `${relative} imports ${imported} from the website`);
    }
  }

  // Every SQL statement in the Postgres store targets a manager_* table, so the
  // manager can share a Postgres cluster without touching application rows.
  const store = source('manager/lib/store-postgres.js');
  const sqlTargets = [...store.matchAll(/(?:CREATE TABLE(?: IF NOT EXISTS)?|INSERT INTO|INTO|FROM|UPDATE|DELETE FROM|REFERENCES|ON)[ \n]+([a-z_][a-z0-9_]*)/g)].map((match) => match[1]);
  const foreignTables = sqlTargets.filter((table) => !table.startsWith('manager_'));
  assert.deepEqual(foreignTables, [], 'store targets a non-manager_* table');
});

test('the manager package carries only its own runtime dependencies', () => {
  const manifest = JSON.parse(source('manager/package.json'));
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['debug', 'discord.js', 'dotenv', 'postgres']);
  assert.equal(manifest.scripts.start, 'node index.js');
});

test('the support manager is absent from the public feature surfaces', () => {
  const readme = source('Readme.md');
  assert.doesNotMatch(readme, /register-bot|\/status-all|multi-bot|Multi-Bot/i);
  const botReadme = source('bot/README.md');
  assert.doesNotMatch(botReadme, /register-bot|status-all/i);
});
