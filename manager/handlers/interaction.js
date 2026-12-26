/**
 * Discord interaction glue for the support-server manager.
 *
 * This file parses options and renders replies; it owns no rules. Two things it
 * does own are security-critical and checked on every dispatch, not once at
 * registration time:
 *
 *   1. the interaction must come from `SUPPORT_GUILD_ID` — DMs and every other
 *      server are refused before the command name is even read;
 *   2. the actor must be authorized for that command and, for a restart, for
 *      that specific bot. The service and controller check it again, so a bug
 *      here cannot become a privilege escalation.
 *
 * Every response is ephemeral, so even inside the support server a reply is
 * visible only to the staff member who invoked it.
 */
import {
  authorizeCommand,
  canSeeBot,
  isSupportGuild,
} from '../lib/authz.js';
import {
  buildAuditEmbed,
  buildBotInfoEmbed,
  buildLogsEmbed,
  buildNotice,
  buildNodesEmbed,
  buildOperationPreviewEmbed,
  buildOperationResultEmbed,
  buildPingEmbed,
  buildRegisterResultEmbed,
  buildStatsEmbed,
  buildStatusAllEmbed,
  buildDatabaseEmbed,
  buildStatusEmbed,
  buildUnregisterConfirmEmbed,
} from '../lib/embeds.js';
import {
  READ_SUBCOMMANDS,
  OPERATE_SUBCOMMANDS,
  OWNER_SUBCOMMANDS,
  COMPONENT_KIND,
  COMMAND_NAME,
  EPHEMERAL,
  buildConfirmComponents,
  optionValue,
  parseButtonId,
  parseNodeList,
  subcommandGroupOf,
  subcommandOf,
} from '../lib/commands.js';
import { parseIdList } from '../lib/config.js';

export const SUPPORT_ONLY_MESSAGE = 'This manager only works inside the PrimeBot support server.';

function memberRoleIds(interaction) {
  const roles = interaction?.member?.roles;
  if (!roles) return [];
  if (Array.isArray(roles)) return roles.map(String);
  if (typeof roles === 'object' && roles.cache && typeof roles.cache.keys === 'function') return [...roles.cache.keys()].map(String);
  return [];
}

export function actorFromInteraction(interaction) {
  const user = interaction?.user || {};
  return {
    userId: user.id ? String(user.id) : null,
    tag: user.tag || user.username || null,
    guildId: interaction?.guildId ? String(interaction.guildId) : null,
    roleIds: memberRoleIds(interaction),
  };
}

async function send(interaction, payload, { ephemeral = true } = {}) {
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply({ ...payload, flags: ephemeral ? EPHEMERAL : undefined });
}

async function defer(interaction, { ephemeral = true, update = false } = {}) {
  if (interaction.deferred || interaction.replied) return;
  if (update && typeof interaction.deferUpdate === 'function') return interaction.deferUpdate();
  if (typeof interaction.deferReply === 'function') return interaction.deferReply({ flags: ephemeral ? EPHEMERAL : undefined });
  return undefined;
}

function notice(message, options) {
  return { embeds: [buildNotice(message, options)] };
}

function validationMessage(result) {
  const lines = (result.errors || [])
    .slice(0, 8)
    .map((entry) => `• ${entry.field}: ${entry.message}`);
  return lines.length ? `The registration is not valid.\n${lines.join('\n')}` : result.message || 'The registration is not valid.';
}

export function createInteractionHandler({ service, config, logger = console }) {
  return (interaction) => {
    dispatch(interaction, { service, config, logger }).catch(async (error) => {
      logger.error?.('[manager] interaction failed:', error?.message || 'unknown error');
      // A deferred interaction would otherwise time out with no reply. The
      // message is fixed: an exception can quote a query or a header.
      try {
        const payload = notice('The manager could not complete that action. Nothing was confirmed; check the audit log.');
        if (interaction.deferred && typeof interaction.editReply === 'function') await interaction.editReply(payload);
        else if (!interaction.replied && typeof interaction.reply === 'function') await interaction.reply({ ...payload, flags: EPHEMERAL });
      } catch {
        // The interaction token may already be gone.
      }
    });
  };
}

export async function dispatch(interaction, { service, config, logger = console } = {}) {
  const isAutocomplete = Boolean(interaction.isAutocomplete?.());

  // The guild gate comes first for every kind of interaction, including a
  // button press and an autocomplete request. A DM reports no guild id, which
  // is also how it is refused.
  if (!isSupportGuild(interaction.guildId, config.supportGuildId)) {
    if (isAutocomplete) return interaction.respond?.([]);
    return send(interaction, notice(SUPPORT_ONLY_MESSAGE, { dangerous: true }));
  }

  if (isAutocomplete) return handleAutocomplete(interaction, { service, config });
  if (interaction.isButton?.()) return handleButton(interaction, { service, config, logger });
  if (interaction.isChatInputCommand?.()) return handleCommand(interaction, { service, config, logger });

  return undefined;
}

async function handleCommand(interaction, { service, config }) {
  const actor = actorFromInteraction(interaction);
  const command = interaction.commandName;
  if (command !== COMMAND_NAME) {
    return send(interaction, notice('Unknown manager command.', { dangerous: true }));
  }

  const subcommand = subcommandOf(interaction) || '';
  const group = subcommandGroupOf(interaction);
  if (group === 'db') return dbCommand(interaction, actor, { service, config }, subcommand);

  switch (subcommand) {
    case 'list':
      return listCommand(interaction, actor, { service, config });
    case 'info':
      return infoCommand(interaction, actor, { service, config });
    case 'status':
      return statusCommand(interaction, actor, { service, config });
    case 'stats':
      return statsCommand(interaction, actor, { service, config });
    case 'ping':
      return pingCommand(interaction, actor, { service, config });
    case 'nodes':
      return nodesCommand(interaction, actor, { service, config });
    case 'logs':
      return logsCommand(interaction, actor, { service, config });
    case 'start':
      return startCommand(interaction, actor, { service, config });
    case 'restart':
      return restartCommand(interaction, actor, { service, config });
    case 'reset':
      return resetCommand(interaction, actor, { service, config });
    case 'register':
      return registerCommand(interaction, actor, { service, config });
    case 'unregister':
      return unregisterCommand(interaction, actor, { service, config });
    case 'audit':
      return auditCommand(interaction, actor, { service, config });
    default:
      return send(interaction, notice('Unknown manager command.', { dangerous: true }));
  }
}

/** `/bot db [overview|stats|usage|optimize|report] bot-name:<bot>`. */
async function dbCommand(interaction, actor, { service, config }, view) {
  const bot = await botFromOption(interaction, service);
  const auth = authorizeCommand({ command: 'db', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  const kind = ['overview', 'stats', 'usage', 'optimize', 'report'].includes(view) ? view : 'overview';
  await defer(interaction);
  const result = await service.dbConsole(bot.botId, kind, actor);
  if (!result.ok) return interaction.editReply(notice(result.message || 'The database diagnostics could not be produced.'));
  return interaction.editReply({ embeds: [buildDatabaseEmbed(result.report)] });
}

function botFromOption(interaction, service) {
  const botId = String(optionValue(interaction, 'bot-name') || '').toLowerCase();
  return botId ? service.getBot(botId) : Promise.resolve(null);
}

/** `/bot list`: every visible bot and its current summary. */
async function listCommand(interaction, actor, { service, config }) {
  const auth = authorizeCommand({ command: 'list', ...actor, config, bot: null });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));

  await defer(interaction);
  const result = await service.statusAll(actor);
  return interaction.editReply({ embeds: [buildStatusAllEmbed(result)] });
}

/** `/bot info`: metadata, readiness, configuration and recent operations. */
async function infoCommand(interaction, actor, { service, config }) {
  const bot = await botFromOption(interaction, service);
  const auth = authorizeCommand({ command: 'info', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  await defer(interaction);
  const info = await service.infoBot(bot.botId);
  if (!info.ok) return interaction.editReply(notice(info.message));
  return interaction.editReply({ embeds: [buildBotInfoEmbed(info)] });
}

/** `/bot status`: current online/offline state and health per node. */
async function statusCommand(interaction, actor, { service, config }) {
  const bot = await botFromOption(interaction, service);
  const auth = authorizeCommand({ command: 'status', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  await defer(interaction);
  const status = await service.statusBot(bot.botId);
  if (!status.ok) return interaction.editReply(notice(status.message));
  return interaction.editReply({ embeds: [buildStatusEmbed(status)] });
}

/** `/bot stats`: live where the adapter reports it, else N/A. */
async function statsCommand(interaction, actor, { service, config }) {
  const bot = await botFromOption(interaction, service);
  const auth = authorizeCommand({ command: 'stats', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  await defer(interaction);
  const stats = await service.statsBot(bot.botId);
  if (!stats.ok) return interaction.editReply(notice(stats.message));
  return interaction.editReply({ embeds: [buildStatsEmbed(stats)] });
}

/** `/bot ping`: controller connectivity and latency. */
async function pingCommand(interaction, actor, { service, config }) {
  const bot = await botFromOption(interaction, service);
  const auth = authorizeCommand({ command: 'ping', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  await defer(interaction);
  const ping = await service.pingBot(bot.botId);
  if (!ping.ok) return interaction.editReply(notice(ping.message));
  return interaction.editReply({ embeds: [buildPingEmbed(ping)] });
}

/** `/bot nodes`: the selected bot's nodes and their individual statuses. */
async function nodesCommand(interaction, actor, { service, config }) {
  const bot = await botFromOption(interaction, service);
  const auth = authorizeCommand({ command: 'nodes', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  await defer(interaction);
  const status = await service.statusBot(bot.botId);
  if (!status.ok) return interaction.editReply(notice(status.message));
  return interaction.editReply({ embeds: [buildNodesEmbed(status)] });
}

/** `/bot logs`: recent runtime output per node, moderator-only. */
async function logsCommand(interaction, actor, { service, config }) {
  const bot = await botFromOption(interaction, service);
  const auth = authorizeCommand({ command: 'logs', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  const limit = optionValue(interaction, 'limit') || 10;
  await defer(interaction);
  const logs = await service.getBotLogs(bot.botId, { limit });
  if (!logs.ok) return interaction.editReply(notice(logs.message));
  return interaction.editReply({ embeds: [buildLogsEmbed(logs)] });
}

/** `/bot start`: start one offline node; runs immediately, not destructive. */
async function startCommand(interaction, actor, { service, config }) {
  const bot = await botFromOption(interaction, service);
  const nodeId = String(optionValue(interaction, 'node-name') || '').toLowerCase();
  const auth = authorizeCommand({ command: 'start', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  await defer(interaction);
  const result = await service.startNodeOperation({ botId: bot.botId, nodeId, actor });
  return interaction.editReply({ embeds: [buildOperationResultEmbed(result, { action: 'start' })] });
}

/** `/bot restart`: confirmation-gated single-node restart. */
async function restartCommand(interaction, actor, { service }) {
  const botId = String(optionValue(interaction, 'bot-name') || '').toLowerCase();
  const nodeId = String(optionValue(interaction, 'node-name') || '').toLowerCase();
  const reason = optionValue(interaction, 'reason') || null;

  // `beginRestart` re-authorizes against the per-bot grants and runs the same
  // cooldown/duplicate checks the restart itself will run.
  const started = await service.beginRestart({ botId, nodeId, reason, actor });
  if (!started.ok) return send(interaction, notice(started.message, { dangerous: true }));

  const nodes = [started.preview.node].filter(Boolean);
  const embed = buildOperationPreviewEmbed({ bot: started.bot, nodeId, nodes, action: 'restart' });
  const components = buildConfirmComponents(COMPONENT_KIND.RESTART, started.confirmation.jti);
  return send(interaction, { embeds: [embed], components });
}

/** `/bot reset`: confirmation-gated stop-then-start recovery. */
async function resetCommand(interaction, actor, { service }) {
  const botId = String(optionValue(interaction, 'bot-name') || '').toLowerCase();
  const nodeId = String(optionValue(interaction, 'node-name') || '').toLowerCase();
  const reason = optionValue(interaction, 'reason') || null;

  const started = await service.beginReset({ botId, nodeId, reason, actor });
  if (!started.ok) return send(interaction, notice(started.message, { dangerous: true }));

  const nodes = [started.preview.node].filter(Boolean);
  const embed = buildOperationPreviewEmbed({ bot: started.bot, nodeId, nodes, action: 'reset' });
  const components = buildConfirmComponents(COMPONENT_KIND.RESET, started.confirmation.jti);
  return send(interaction, { embeds: [embed], components });
}

async function registerCommand(interaction, actor, { service, config }) {
  const auth = authorizeCommand({ command: 'register', ...actor, config, bot: null });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));

  const input = {
    botId: optionValue(interaction, 'bot-name'),
    botName: optionValue(interaction, 'bot_name'),
    discordApplicationId: optionValue(interaction, 'discord_application_id'),
    hostingProvider: optionValue(interaction, 'hosting_provider'),
    managementAdapter: optionValue(interaction, 'management_adapter'),
  };

  const nodesOption = optionValue(interaction, 'nodes');
  if (nodesOption != null) input.nodes = parseNodeList(nodesOption);

  const roles = optionValue(interaction, 'authorized_roles');
  if (roles != null) input.authorizedRoleIds = parseIdList(roles);
  const users = optionValue(interaction, 'authorized_users');
  if (users != null) input.authorizedUserIds = parseIdList(users);
  const cooldown = optionValue(interaction, 'cooldown_seconds');
  if (cooldown != null) input.cooldownSeconds = cooldown;

  const result = await service.registerBot(input, actor);
  if (!result.ok) {
    return send(interaction, notice(result.code === 'not_authorized' ? result.message : validationMessage(result), { dangerous: true }));
  }
  return send(interaction, { embeds: [buildRegisterResultEmbed(result)] });
}

async function unregisterCommand(interaction, actor, { service }) {
  const botId = String(optionValue(interaction, 'bot-name') || '').toLowerCase();
  const started = await service.beginUnregister({ botId, actor });
  if (!started.ok) return send(interaction, notice(started.message, { dangerous: true }));

  const components = buildConfirmComponents(COMPONENT_KIND.UNREGISTER, started.confirmation.jti);
  return send(interaction, { embeds: [buildUnregisterConfirmEmbed(started.bot)], components });
}

async function auditCommand(interaction, actor, { service }) {
  const botId = String(optionValue(interaction, 'bot-name') || '') || null;
  const limit = optionValue(interaction, 'limit') || 20;
  const result = await service.listAudit({ botId, actor, limit });
  if (!result.ok) return send(interaction, notice(result.message, { dangerous: true }));
  return send(interaction, { embeds: [buildAuditEmbed({ entries: result.entries, bot: result.bot })] });
}

async function handleButton(interaction, { service, config }) {
  const parsed = parseButtonId(interaction.customId);
  if (!parsed) return send(interaction, notice('Unknown button.', { dangerous: true }));

  const actor = actorFromInteraction(interaction);

  if (parsed.decision === 'cancel') {
    const consumed = await service.store.consumeConfirmation(parsed.jti, {
      actorId: actor.userId,
      guildId: actor.guildId,
      now: Date.now(),
    });
    if (!consumed.ok) return send(interaction, notice('That confirmation is no longer valid.', { dangerous: true }));
    return send(interaction, notice('Cancelled. Nothing was restarted.'));
  }

  // Check ownership before deferring. Consuming inside the service is still the
  // atomic step; this is what stops a stranger's click from editing the
  // requester's prompt out from under them.
  const pending = await service.store.peekConfirmation(parsed.jti);
  if (!pending) return send(interaction, notice('That confirmation is no longer valid.', { dangerous: true }));
  if (String(pending.actorId) !== String(actor.userId) || String(pending.guildId) !== String(actor.guildId)) {
    return send(interaction, notice('That confirmation belongs to another support member.', { dangerous: true }));
  }
  if (new Date(pending.expiresAt).getTime() <= Date.now()) {
    return send(interaction, notice('That confirmation has expired. Run the command again.', { dangerous: true }));
  }

  await defer(interaction, { update: true });

  if (parsed.kind === COMPONENT_KIND.RESTART || parsed.kind === COMPONENT_KIND.RESET) {
    const confirmation = await service.store.peekConfirmation(parsed.jti);
    const action = parsed.kind === COMPONENT_KIND.RESET ? 'reset' : 'restart';
    const result = await service.confirmOperation({ jti: parsed.jti, actor });
    await maybeAlert(interaction, config, result, { action: confirmation?.action === 'reset' ? 'reset' : action });
    return interaction.editReply({
      embeds: [buildOperationResultEmbed(result, { action: confirmation?.action === 'reset' ? 'reset' : action })],
      components: buildConfirmComponents(parsed.kind, parsed.jti, { disabled: true }),
    });
  }

  if (parsed.kind === COMPONENT_KIND.UNREGISTER) {
    const result = await service.confirmUnregister({ jti: parsed.jti, actor });
    const embed = buildNotice(
      result.ok ? `Removed ${result.bot?.botName || 'the bot'} (${result.bot?.botId || 'unknown'}).` : result.message,
      { dangerous: !result.ok },
    );
    return interaction.editReply({
      embeds: [embed],
      components: buildConfirmComponents(COMPONENT_KIND.UNREGISTER, parsed.jti, { disabled: true }),
    });
  }

  return interaction.editReply(notice('Nothing to do.'));
}

/**
 * Best-effort failure alert for a configured support channel.
 *
 * A recovery timeout is otherwise visible only to the person who pressed the
 * button. The alert is deliberately a second, independent destination: a failed
 * channel must not change the result of the restart or the reply.
 */
async function maybeAlert(interaction, config, result, { action = 'restart' } = {}) {
  if (!config.alertChannelId || result?.ok) return;
  try {
    const channel = await interaction.client?.channels?.fetch?.(config.alertChannelId);
    if (channel?.isTextBased?.() && String(channel.guildId) === String(config.supportGuildId)) {
      await channel.send({ embeds: [buildOperationResultEmbed(result, { action })], allowed_mentions: { parse: [] } });
    }
  } catch {
    // Alerts are best-effort; the audit log and the reply remain the record.
  }
}

async function handleAutocomplete(interaction, { service, config }) {
  const actor = actorFromInteraction(interaction);
  const focused = interaction.options?.getFocused?.(true) || { name: null, value: '' };
  const query = String(focused.value || '').toLowerCase();

  // The moderator center's options are `bot-name` and `node-name`. Autocomplete
  // is a convenience only; every handler re-validates the pair server-side.
  if (focused.name === 'bot-name') {
    const bots = await service.listBotsForActor(actor);
    return interaction.respond?.(
      bots
        .filter((bot) => !query || bot.botId.includes(query) || bot.botName.toLowerCase().includes(query))
        .slice(0, 25)
        .map((bot) => ({ name: `${bot.botName} (${bot.botId})`, value: bot.botId })),
    );
  }

  if (focused.name === 'node-name') {
    // The sibling option's value is available during autocomplete; it restricts
    // the suggestions to the selected bot's own nodes.
    const botId = String(optionValue(interaction, 'bot-name') || '').toLowerCase();
    const bot = botId ? await service.getBot(botId) : null;
    if (!bot || !canSeeBot(bot, actor, config)) return interaction.respond?.([]);
    const choices = bot.nodes.map((node) => ({ name: `${node.nodeId} (${node.adapter || bot.managementAdapter})`, value: node.nodeId }));
    return interaction.respond?.(choices.filter((choice) => !query || choice.value.includes(query)).slice(0, 25));
  }

  return interaction.respond?.([]);
}
