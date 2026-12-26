/**
 * The support-server authorization boundary.
 *
 * The manager is an internal tool for one Discord server. These tests pin the
 * three layers that keep it there: the guild check (including DMs), the
 * owner-only registry commands, and the per-bot restart grants. Every one of
 * them is evaluated per call, not at command-registration time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  authorizeCommand,
  canSeeBot,
  visibleBots,
  isSupportGuild,
  isOwner,
  DENIAL,
} = await import('../manager/lib/authz.js');

const GUILD = '111111111111111111';
const OTHER_GUILD = '222222222222222222';
const OWNER = '333333333333333333';
const STAFF = '444444444444444444';
const MODERATOR = '555555555555555555';
const STRANGER = '666666666666666666';
const STAFF_ROLE = '777777777777777777';
const BOT_ROLE = '888888888888888888';

const config = {
  supportGuildId: GUILD,
  ownerIds: [OWNER],
  staffUserIds: [STAFF],
  staffRoleIds: [STAFF_ROLE],
};

const bot = {
  botId: 'primebot',
  authorizedUserIds: [MODERATOR],
  authorizedRoleIds: [BOT_ROLE],
};

function auth(command, overrides = {}) {
  return authorizeCommand({
    command,
    guildId: GUILD,
    userId: STRANGER,
    roleIds: [],
    config,
    bot,
    ...overrides,
  });
}

test('DMs and every other guild are refused before any role is examined', () => {
  assert.equal(isSupportGuild(null, GUILD), false);
  assert.equal(isSupportGuild(OTHER_GUILD, GUILD), false);
  assert.equal(isSupportGuild(GUILD, GUILD), true);

  assert.equal(auth('restart', { guildId: null }).reason, DENIAL.DM_NOT_ALLOWED);
  assert.equal(auth('restart', { guildId: null, userId: OWNER }).reason, DENIAL.DM_NOT_ALLOWED);
  assert.equal(auth('restart', { guildId: OTHER_GUILD, userId: OWNER }).reason, DENIAL.WRONG_GUILD);
  assert.equal(auth('status-all', { guildId: OTHER_GUILD }).reason, DENIAL.WRONG_GUILD);
  assert.equal(auth('register-bot', { guildId: OTHER_GUILD, userId: OWNER }).reason, DENIAL.WRONG_GUILD);
});

test('an unconfigured support guild fails closed', () => {
  const result = authorizeCommand({ command: 'status-all', guildId: GUILD, userId: OWNER, config: {}, bot });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, DENIAL.GUILD_NOT_CONFIGURED);
});

test('registration and removal are owner-only', () => {
  assert.equal(isOwner(OWNER, config), true);
  assert.equal(isOwner(STAFF, config), false);

  assert.equal(auth('register-bot', { userId: OWNER }).allowed, true);
  assert.equal(auth('unregister-bot', { userId: OWNER }).allowed, true);
  assert.equal(auth('register-bot', { userId: STAFF }).reason, DENIAL.OWNER_ONLY);
  assert.equal(auth('unregister-bot', { userId: MODERATOR }).reason, DENIAL.OWNER_ONLY);

  // A global staff role is not ownership either.
  assert.equal(auth('register-bot', { roleIds: [STAFF_ROLE] }).reason, DENIAL.OWNER_ONLY);
});

test('restart grants are additive: global staff, global role, per-bot user, per-bot role', () => {
  assert.equal(auth('restart', { userId: STAFF }).allowed, true);
  assert.equal(auth('restart', { roleIds: [STAFF_ROLE] }).allowed, true);
  assert.equal(auth('restart', { userId: MODERATOR }).allowed, true);
  assert.equal(auth('restart', { roleIds: [BOT_ROLE] }).allowed, true);
  assert.equal(auth('restart', { userId: STRANGER }).allowed, false);
  assert.equal(auth('restart', { userId: STRANGER }).reason, DENIAL.BOT_NOT_AUTHORIZED);
  assert.equal(auth('restart', { userId: OWNER }).allowed, true);
});

test('a grant on one bot does not authorize another bot', () => {
  const other = { botId: 'otherbot', authorizedUserIds: [], authorizedRoleIds: [] };
  assert.equal(auth('restart', { userId: MODERATOR, bot: other }).allowed, false);
  assert.equal(auth('restart', { userId: STAFF, bot: other }).allowed, true, 'global staff still applies');
});

test('status-all and audit are staff commands, not public ones', () => {
  assert.equal(auth('status-all', { userId: STAFF, bot: null }).allowed, true);
  assert.equal(auth('status-all', { userId: STRANGER, bot: null }).allowed, false);
  assert.equal(auth('audit', { userId: STAFF, bot: null }).allowed, true);
  assert.equal(auth('audit', { userId: MODERATOR, bot }).allowed, true);
  assert.equal(auth('audit', { userId: MODERATOR, bot: null }).allowed, false, 'a per-bot grant is not a global audit grant');
  assert.equal(auth('audit', { userId: OWNER, bot: null }).allowed, true);
});

test('visitor visibility follows the same grants', () => {
  const bots = [bot, { botId: 'otherbot', authorizedUserIds: [], authorizedRoleIds: [] }];
  assert.equal(canSeeBot(bot, { userId: MODERATOR, roleIds: [] }, config), true);
  assert.equal(canSeeBot(bots[1], { userId: MODERATOR, roleIds: [] }, config), false);
  assert.deepEqual(visibleBots(bots, { userId: OWNER, roleIds: [] }, config).map((entry) => entry.botId), ['primebot', 'otherbot']);
  assert.deepEqual(visibleBots(bots, { userId: MODERATOR, roleIds: [] }, config).map((entry) => entry.botId), ['primebot']);
  assert.deepEqual(visibleBots(bots, { userId: STAFF, roleIds: [] }, config).map((entry) => entry.botId), ['primebot', 'otherbot']);
});

test('an unknown command is refused rather than falling through', () => {
  assert.equal(auth('shutdown', { userId: OWNER }).allowed, true, 'owners pass the gate; the dispatcher still has no such command');
  assert.equal(auth('shutdown', { userId: STAFF }).reason, DENIAL.UNKNOWN_COMMAND);
});
