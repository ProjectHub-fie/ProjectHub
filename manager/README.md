# PrimeBot Support Manager

An independent Discord process that monitors and remotely restarts registered
bots and their hosting nodes — including nodes whose bot process is completely
stopped.

This is an **internal support-server operational tool**. It is not a PrimeBot
feature, it is not listed in the bot's help menu, the website, the dashboard or
any public feature list, and it only answers inside the configured
`SUPPORT_GUILD_ID`. Commands are registered as guild commands in that one
server; global commands are explicitly cleared on startup. Every interaction —
including a button press and an autocomplete request — is re-checked against the
support guild and the caller's grants.

## Why it is separate

The manager has its own Discord application, its own gateway connection, its own
token, and its own Postgres database (`MANAGER_DATABASE_URL`). It imports no
managed bot, no application route and no application database. That is what lets
it answer while ProjectHub, PrimeBot or any other managed bot is offline, which
is the only situation in which it is useful.

```
Discord (support guild only)
        │
        ▼
manager/index.js ──► manager/lib/controller.js ──► adapter registry
        │                    │                       ├─ http-graceful
        │                    │                       ├─ docker-engine
        │                    │                       ├─ wispbyte
        │                    │                       └─ manual
        │                    ▼
        └──────────► MANAGER_DATABASE_URL (own database:
                     bots, nodes, operations, status, audit, confirmations)
```

## Hosting-provider support

Only mechanisms that are officially documented and authenticated are
implemented. Nothing here guesses a panel endpoint.

| Adapter | Graceful restart (node online) | External restart (node stopped) | Mechanism |
| --- | --- | --- | --- |
| `http-graceful` | Yes | No | HMAC-signed `POST` to a management endpoint the node exposes. The endpoint is operator-supplied; this repository does not install one inside a managed bot. |
| `docker-engine` | No | **Yes** | Docker Engine API `POST /containers/{id}/restart` over a Unix socket or TLS-authenticated remote daemon. Verified against the documented Engine API. |
| `wispbyte` | No | **No** | WispByte publishes no supported authenticated restart API this project can rely on. The adapter is monitoring-only. |
| `manual` | No | No | Monitoring only; a human restarts the node in the hosting panel. |

**External restart report:** Docker Engine is the only adapter shipped here that
can start a completely stopped node. A WispByte-hosted bot can be monitored, and
can be restarted when its process is online if it exposes a signed management
endpoint, but a stopped WispByte node must be restarted from the WispByte panel.
The command says that explicitly (`external_restart_unavailable`) rather than
reporting a success that did not happen. Adding another provider means writing
one object with `getStatus`, `getHealth`, `restart`, `supportsGracefulRestart`
and `supportsExternalRestart` and passing it to
`createAdapterRegistry({ adapters: [...] })`.

A node whose health endpoint has not been configured yet is not reported as
offline. It is `Unknown`, with the missing field named by `nodeReadiness`.

## Security model

- **Support guild only.** `SUPPORT_GUILD_ID` is required and has no default. DMs
  and every other server are refused, including for the owner.
- **Owner-only registry changes.** `MANAGER_OWNER_IDS` controls
  `/register-bot`, `/unregister-bot` and registry configuration. Staff cannot
  register, remove or reconfigure a bot even if they can restart it.
- **Per-bot restart grants.** `MANAGER_STAFF_USER_IDS` and
  `MANAGER_STAFF_ROLE_IDS` are global grants. A bot's own `authorized_users` and
  `authorized_roles` apply to that bot only. `/status-all` is a global-staff
  command; `/audit` scoped to a bot is readable by that bot's grant.
- **Credentials are encrypted at rest** with AES-256-GCM under
  `MANAGER_ENCRYPTION_KEY`. They are never accepted as Discord command options
  and never rendered in an embed, log line or audit row. `publicBotView` strips
  every URL and credential before an embed sees a registry entry.
- **Signed requests and replay protection.** Node restart requests carry an
  HMAC over method, path, timestamp, nonce and a body hash. The verifier enforces
  a bounded clock skew and a nonce cache, so a captured request cannot be
  replayed. The same helpers are exported for a management endpoint to use.
- **Confirmation, cooldown, duplicate prevention.** A restart requires a
  one-time button confirmation bound to the actor, guild and target; the
  confirmation row is consumed atomically. Cooldowns are per bot and can be
  overridden per node. One active root operation per bot is enforced by a
  database unique index, not only by an in-process check.
- **Audit log access.** `/audit` is a staff command; a per-bot grant reads that
  bot's entries, a global grant or ownership reads all. Rows contain the actor,
  guild, action, bot, node, outcome and a small non-secret detail object.
- **Ephemeral replies.** Every manager response is ephemeral, so even inside the
  support server it is visible only to the staff member who invoked it.

## Setup

1. Create a Discord application and bot for the manager. It is a **separate**
   application from the managed bots; do not reuse their tokens.
2. Invite it to the PrimeBot support server with the `applications.commands`
   and `bot` scopes. It needs no message-content intent — only `Guilds`, which
   is what slash commands require.
3. Create a Postgres database for the manager. Do not point
   `MANAGER_DATABASE_URL` at the ProjectHub database or at a managed bot's
   database. Tables are created lazily on first boot:
   `manager_bots`, `manager_nodes`, `manager_operations`, `manager_node_status`,
   `manager_audit_log`, `manager_confirmations`.
4. Install and start from the repository (the manager reuses only the pure
   `api/_lib/db-url.js` connection-string normaliser; if you deploy `manager/`
   on its own, copy that one file with it):

   ```bash
   cd manager
   npm install
   node index.js
   ```

   On startup the manager clears global application commands, registers the six
   commands in `SUPPORT_GUILD_ID`, and prints the adapter capability report,
   including the WispByte refusal.

### Environment

| Variable | Required | Purpose |
| --- | --- | --- |
| `MANAGER_BOT_TOKEN` | yes | The manager application's bot token |
| `SUPPORT_GUILD_ID` | yes | The only guild where commands may run |
| `MANAGER_DATABASE_URL` | yes | The manager's own Postgres database |
| `MANAGER_ENCRYPTION_KEY` | yes | 32-byte hex/base64 key (or a stable passphrase, hashed once) |
| `MANAGER_OWNER_IDS` | yes | Comma-separated Discord user ids allowed to register/remove bots |
| `MANAGER_STAFF_USER_IDS` | no | Comma-separated user ids granted restart/status/audit |
| `MANAGER_STAFF_ROLE_IDS` | no | Comma-separated role ids granted the same |
| `MANAGER_RESTART_COOLDOWN_SECONDS` | no | Default cooldown, `60` |
| `MANAGER_HEALTH_TIMEOUT_MS` | no | Health probe timeout, `5000` |
| `MANAGER_RECOVERY_TIMEOUT_MS` | no | How long to wait for recovery, `180000` |
| `MANAGER_RECOVERY_POLL_MS` | no | Recovery poll interval, `5000` |
| `MANAGER_CONFIRMATION_TTL_MS` | no | Confirmation lifetime, `120000` |
| `MANAGER_ALERT_CHANNEL_ID` | no | Support channel that also receives restart failures (including recovery timeouts); `allowed_mentions` is pinned off |

Nothing secret belongs in a tracked file. Changing `MANAGER_ENCRYPTION_KEY`
makes every stored node credential unreadable; rotate the credentials with it.

## Registering a bot

Metadata can be set from Discord; node URLs and credentials cannot. Discord
stores command payloads, so a credential typed as an option would be retained by
Discord and visible in the client.

```text
/register-bot bot_id:primebot bot_name:PrimeBot \
  discord_application_id:123456789012345678 \
  hosting_provider:docker management_adapter:docker-engine \
  nodes:sn1,sn2,sn3 authorized_roles:777777777777777777 cooldown_seconds:90
```

Then apply node configuration from a trusted machine:

```bash
MANAGER_DATABASE_URL='postgres://...' \
MANAGER_ENCRYPTION_KEY='...' \
  node manager/scripts/register-bot.mjs --file manager/registry.example.json
```

`registry.example.json` shows the accepted shape. A node may carry:

```json
{
  "nodeId": "sn1",
  "adapter": "docker-engine",
  "config": {
    "healthUrl": "https://sn1.example.internal/health",
    "managementUrl": "https://sn1.example.internal/manager/restart",
    "expectedApplicationId": "123456789012345678",
    "expectedBotId": "primebot",
    "containerId": "primebot-sn1",
    "dockerHost": "unix:///var/run/docker.sock"
  },
  "credentials": {
    "signingSecret": "shared with the node's management endpoint",
    "dockerCa": "optional CA PEM for a remote daemon",
    "dockerCert": "optional client certificate PEM",
    "dockerKey": "optional client key PEM"
  }
}
```

`dockerHost` accepts `unix:///path`, `https://host:port` (TLS) and plaintext
`http://`/`tcp://` only for a loopback host. Plaintext to a remote daemon is
refused; an unauthenticated restart endpoint is not a management channel.

The script also supports `--list`, `--remove <bot_id>` and `--capabilities`.
Credentials are sealed before the insert and are never printed.

## Commands

All commands are ephemeral, guild-only and re-authorized on every interaction.

| Command | Who | Behaviour |
| --- | --- | --- |
| `/restart bot:<id> node:<node>` | authorized staff | Probes the node, asks for confirmation, restarts gracefully if reachable or through an external adapter if stopped, waits for recovery, verifies identity, reports and audits. |
| `/restart bot:<id> node:all` | authorized staff | Restarts every node **one at a time**; the next node starts only after the previous one is verified online, so an active-active bot keeps its remaining shards. |
| `/status bot:<id>` | authorized staff for that bot | State, failure layer, identity verification, uptime and last check for every node. |
| `/status-all` | global staff/owner | The same summary for every bot the caller may see. |
| `/register-bot …` | owner | Registers or updates bot metadata and node ids. |
| `/unregister-bot bot:<id>` | owner | Confirmed removal. Audit history is kept. |
| `/audit [bot] [limit]` | authorized staff | Recent restart/registry entries. |

The restart algorithm is fixed:

1. Validate `bot_id` and `node_id`.
2. Re-check the moderator's authorization for that bot.
3. Reject an existing active operation and an active cooldown.
4. Inspect the node (container state plus health endpoint).
5. If reachable, use the signed graceful-restart mechanism.
6. Only if stopped/unreachable, use an adapter that supports external restart.
7. Never send an HTTP request to a stopped node.
8. Poll until recovery or timeout.
9. Verify process health and expected bot identity (application id / bot id).
10. Report success or the exact failure in Discord.
11. Write the outcome to the audit log.

Failure codes are distinct because the operator's next action differs:
`external_restart_unavailable`, `restart_failed`, `recovery_timeout`,
`identity_mismatch`, `operation_in_progress`, `cooldown`, `not_authorized`,
`invalid_bot`, `invalid_node`, `bot_disabled`.

## Monitoring states

| State | Meaning |
| --- | --- |
| `online` | Health endpoint answered and, when configured, the identity matched |
| `degraded` | Container reachable but the process is unhealthy, or the identity mismatched |
| `restarting` | The hosting layer reports the container restarting |
| `stopped` | Container stopped, or nothing is listening and no container evidence exists |
| `unreachable` | The health probe timed out |
| `unknown` | No probe is configured yet, or the adapter cannot observe the node |

The failure layer is reported separately: `process`, `container`, `network`,
`identity`, `credentials` or `unverified`. That is what distinguishes "the
container is up and the bot inside it is crash-looping" from "the node is gone".

Uptime is anchored to the first `online` observation and cleared on the next
non-online one; `lastOnlineAt` is kept and shown as the last successful health
check. A recovery that times out produces a failed operation, a failure embed to
the requester, and — when `MANAGER_ALERT_CHANNEL_ID` is set — the same embed in
that support channel. It never reports success with empty tiles.

## Tests

The manager's tests need no gateway and no database:

```bash
npm run test:unit
# or
node --test --test-force-exit tests/manager-*.test.mjs
```

They cover multiple bots and nodes, online graceful restart, completely stopped
nodes, the WispByte refusal, failed requests, recovery timeouts, identity
mismatch, unauthorized moderators, duplicate requests, cooldowns, sequential
restart-all, confirmation ownership/replay, guild and DM rejection, and a
manager that keeps answering while every managed node is stopped.

The Postgres store test runs only when a scratch database is provided:

```bash
MANAGER_DATABASE_URL='postgres://...' node --test --test-force-exit tests/manager-store-postgres.test.mjs
```
