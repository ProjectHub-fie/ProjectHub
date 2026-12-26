#!/usr/bin/env node
/**
 * Registry administration from a trusted machine.
 *
 * Credentials must never be typed into a Discord option: the command payload is
 * stored by Discord and shown in its client. So `/bot register` records the
 * metadata, and this script is how the health URLs, restart endpoints and node
 * credentials get in. The file is read locally, sealed with the manager's
 * encryption key, and nothing secret is printed.
 *
 *   DATABASE_URL=... MANAGER_ENCRYPTION_KEY=... \
 *     node manager/scripts/register-bot.mjs --file manager/registry.example.json
 *   # MANAGER_DATABASE_URL overrides DATABASE_URL when both are set.
 *
 *   node manager/scripts/register-bot.mjs --list
 *   node manager/scripts/register-bot.mjs --remove primebot
 *   node manager/scripts/register-bot.mjs --capabilities
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { createSecretBox, redactSecrets } from '../lib/crypto.js';
import { parseRegistryFile, publicBotView } from '../lib/registry-logic.js';
import { createAdapterRegistry } from '../lib/adapters/index.js';
import { createPostgresStore } from '../lib/store-postgres.js';
import { createManagerService } from '../lib/service.js';
import { loadManagerConfig, resolveDatabaseUrl } from '../lib/config.js';

function parseArgs(argv) {
  const args = { file: null, list: false, remove: null, capabilities: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--file' || arg === '-f') args.file = argv[++index] || null;
    else if (arg === '--remove') args.remove = argv[++index] || null;
    else if (arg === '--list') args.list = true;
    else if (arg === '--capabilities') args.capabilities = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function printBots(bots) {
  if (!bots.length) {
    console.log('No bots are registered.');
    return;
  }
  for (const bot of bots) {
    console.log(`${bot.botId} — ${bot.botName} · ${bot.hostingProvider}/${bot.managementAdapter}`);
    for (const node of bot.nodes) {
      const issues = node.issues.length ? ` · issues: ${node.issues.join(', ')}` : '';
      console.log(`  - ${node.nodeId} (${node.adapter})${issues}`);
    }
  }
}

async function readRegistry(file) {
  if (!file) throw new Error('--file is required (use - to read stdin)');
  if (file === '-') {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  return readFileSync(file, 'utf8');
}

function scrubError(message) {
  let password = '';
  const databaseUrl = resolveDatabaseUrl(process.env);
  try {
    password = new URL(databaseUrl).password ? decodeURIComponent(new URL(databaseUrl).password) : '';
  } catch {
    password = '';
  }
  return redactSecrets(String(message ?? ''), [process.env.MANAGER_ENCRYPTION_KEY, password]);
}

async function run() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: register-bot.mjs (--file <path|-> | --list | --remove <bot_id> | --capabilities)');
    return 0;
  }

  const config = loadManagerConfig(process.env);
  if (!config.databaseUrl) throw new Error('A database URL is required (set MANAGER_DATABASE_URL or DATABASE_URL)');
  if (!config.encryptionKey) throw new Error('MANAGER_ENCRYPTION_KEY is required');

  const secretBox = createSecretBox(config.encryptionKey);
  const store = createPostgresStore({ databaseUrl: config.databaseUrl, secretBox });
  await store.ensureSchema();
  const adapters = createAdapterRegistry();
  const service = createManagerService({ store, adapters, config });
  const system = { system: true, tag: 'cli' };

  try {
    if (args.capabilities) {
      for (const capability of service.capabilities()) {
        const mode = capability.graceful || capability.external ? 'restart' : 'monitor-only';
        console.log(`${capability.id}: ${mode}${capability.reason ? ` (${capability.reason})` : ''}`);
        if (capability.note) console.log(`  ${capability.note}`);
      }
      return 0;
    }

    if (args.list) {
      printBots((await service.listBots()).map(publicBotView));
      return 0;
    }

    if (args.remove) {
      const result = await service.unregisterBot(args.remove, system);
      if (!result.ok) {
        console.error(result.message || 'Could not remove the bot.');
        return 1;
      }
      console.log(`removed ${result.bot.botId} (${result.bot.nodes.length} node(s)); audit history kept`);
      return 0;
    }

    const parsed = parseRegistryFile(await readRegistry(args.file));
    if (!parsed.ok) {
      for (const entry of parsed.errors) console.error(`${entry.field}: ${entry.message}`);
      return 1;
    }

    let failures = 0;
    for (const entry of parsed.entries) {
      const result = await service.registerBot(entry, system);
      if (!result.ok) {
        failures += 1;
        console.error(`✗ ${entry.botId || entry.bot_id || '(unnamed)'}: ${result.message}`);
        for (const error of result.errors || []) console.error(`  ${error.field}: ${error.message}`);
        continue;
      }
      console.log(`✓ ${result.bot.botId}: ${result.created ? 'registered' : 'updated'} (${result.bot.nodes.length} node(s))`);
    }
    return failures ? 1 : 0;
  } finally {
    await store.close();
  }
}

run()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error('[register-bot]', scrubError(error.message));
    process.exitCode = 1;
  });
