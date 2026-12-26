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
  buildNotice,
  buildRegisterResultEmbed,
  buildRestartPreviewEmbed,
  buildRestartResultEmbed,
  buildStatusAllEmbed,
  buildStatusEmbed,
  buildUnregisterConfirmEmbed,
} from '../lib/embeds.js';
import {
  COMPONENT_KIND,
  EPHEMERAL,
  buildConfirmComponents,
  optionValue,
  parseButtonId,
  parseNodeList,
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

  if (command === 'status') return statusCommand(interaction, actor, { service, config });
  if (command === 'status-all') return statusAllCommand(interaction, actor, { service, config });
  if (command === 'restart') return restartCommand(interaction, actor, { service, config });
  if (command === 'register-bot') return registerCommand(interaction, actor, { service, config });
  if (command === 'unregister-bot') return unregisterCommand(interaction, actor, { service, config });
  if (command === 'audit') return auditCommand(interaction, actor, { service, config });

  return send(interaction, notice('Unknown manager command.', { dangerous: true }));
}

async function statusCommand(interaction, actor, { service, config }) {
  const botId = String(optionValue(interaction, 'bot') || '').toLowerCase();
  const bot = botId ? await service.getBot(botId) : null;

  const auth = authorizeCommand({ command: 'status', ...actor, config, bot });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));
  if (!bot) return send(interaction, notice('That bot is not registered.'));

  await defer(interaction);
  const status = await service.statusBot(botId);
  if (!status.ok) return interaction.editReply(notice(status.message));
  return interaction.editReply({ embeds: [buildStatusEmbed(status)] });
}

async function statusAllCommand(interaction, actor, { service, config }) {
  const auth = authorizeCommand({ command: 'status-all', ...actor, config, bot: null });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));

  await defer(interaction);
  const result = await service.statusAll(actor);
  return interaction.editReply({ embeds: [buildStatusAllEmbed(result)] });
}

async function restartCommand(interaction, actor, { service }) {
  const botId = String(optionValue(interaction, 'bot') || '').toLowerCase();
  const nodeId = String(optionValue(interaction, 'node') || '').toLowerCase();
  const reason = optionValue(interaction, 'reason') || null;

  // `beginRestart` re-authorizes against the per-bot grants and runs the same
  // cooldown/duplicate checks the restart itself will run.
  const started = await service.beginRestart({ botId, nodeId, reason, actor });
  if (!started.ok) return send(interaction, notice(started.message, { dangerous: true }));

  const readiness = started.preview.readiness || [];
  const nodes = nodeId === 'all' ? started.preview.nodes : [started.preview.node].filter(Boolean);
  const embed = buildRestartPreviewEmbed({ bot: started.bot, nodeId, nodes, readiness });
  const components = buildConfirmComponents(COMPONENT_KIND.RESTART, started.confirmation.jti);
  return send(interaction, { embeds: [embed], components });
}

async function registerCommand(interaction, actor, { service, config }) {
  const auth = authorizeCommand({ command: 'register-bot', ...actor, config, bot: null });
  if (!auth.allowed) return send(interaction, notice(auth.message, { dangerous: true }));

  const input = {
    botId: optionValue(interaction, 'bot_id'),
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
  const botId = String(optionValue(interaction, 'bot_id') || '').toLowerCase();
  const started = await service.beginUnregister({ botId, actor });
  if (!started.ok) return send(interaction, notice(started.message, { dangerous: true }));

  const components = buildConfirmComponents(COMPONENT_KIND.UNREGISTER, started.confirmation.jti);
  return send(interaction, { embeds: [buildUnregisterConfirmEmbed(started.bot)], components });
}

async function auditCommand(interaction, actor, { service }) {
  const botId = optionValue(interaction, 'bot') || null;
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

  if (parsed.kind === COMPONENT_KIND.RESTART) {
    const result = await service.confirmRestart({ jti: parsed.jti, actor });
    await maybeAlert(interaction, config, result);
    return interaction.editReply({
      embeds: [buildRestartResultEmbed(result)],
      components: buildConfirmComponents(COMPONENT_KIND.RESTART, parsed.jti, { disabled: true }),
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
async function maybeAlert(interaction, config, result) {
  if (!config.alertChannelId || result?.ok) return;
  try {
    const channel = await interaction.client?.channels?.fetch?.(config.alertChannelId);
    if (channel?.isTextBased?.() && String(channel.guildId) === String(config.supportGuildId)) {
      await channel.send({ embeds: [buildRestartResultEmbed(result)], allowed_mentions: { parse: [] } });
    }
  } catch {
    // Alerts are best-effort; the audit log and the reply remain the record.
  }
}

async function handleAutocomplete(interaction, { service, config }) {
  const actor = actorFromInteraction(interaction);
  const focused = interaction.options?.getFocused?.(true) || { name: null, value: '' };
  const query = String(focused.value || '').toLowerCase();

  if (focused.name === 'bot' || focused.name === 'bot_id') {
    const bots = await service.listBotsForActor(actor);
    return interaction.respond?.(
      bots
        .filter((bot) => !query || bot.botId.includes(query) || bot.botName.toLowerCase().includes(query))
        .slice(0, 25)
        .map((bot) => ({ name: `${bot.botName} (${bot.botId})`, value: bot.botId })),
    );
  }

  if (focused.name === 'node') {
    const botId = String(optionValue(interaction, 'bot') || '').toLowerCase();
    const bot = botId ? await service.getBot(botId) : null;
    if (!bot || !canSeeBot(bot, actor, config)) return interaction.respond?.([]);
    const choices = [
      { name: 'all — every node, sequentially', value: 'all' },
      ...bot.nodes.map((node) => ({ name: `${node.nodeId} (${node.adapter || bot.managementAdapter})`, value: node.nodeId })),
    ];
    return interaction.respond?.(choices.filter((choice) => !query || choice.value.includes(query)).slice(0, 25));
  }

  return interaction.respond?.([]);
}
