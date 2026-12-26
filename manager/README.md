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

The manager has its own Discord application, its own gateway connection and its
own token. It imports no managed bot and no application route — that is what
lets it answer while ProjectHub, PrimeBot or any other managed bot is offline.

Its own `manager_*` tables (bots, nodes, operations, status, audit,
confirmations) live in a Postgres database whose connection string comes from
`MANAGER_DATABASE_URL` when set, otherwise from the application's `DATABASE_URL`.
All tables are namespaced `manager_*`, so sharing a Postgres cluster is safe and
is the supported way to manage bots remotely from any host that carries the
standard connection string.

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
        └──────────► DATABASE_URL / MANAGER_DATABASE_URL
                     (manager_* tables only)
```

## Hosting-provider support

Only mechanisms that are officially documented and authenticated are
implemented. Nothing here guesses a panel endpoint.

| Adapter | Graceful restart (node online) | External restart (node stopped) | Mechanism |
| --- | --- | --- | --- |
| `http-graceful` | Yes | No | HMAC-signed `POST` to a management endpoint the node exposes. The endpoint is operator-supplied; this repository does not install one inside a managed bot. |
| `docker-engine` | No | **Yes** | Docker Engine API over a Unix socket or TLS-authenticated remote daemon — verified against the documented Engine API. Also implements external `start`, `stop` (used by `reset`), live `stats` and container `logs`. |
| `wispbyte` | No | **No** | WispByte publishes no supported authenticated restart API this project can rely on. The adapter is monitoring-only. |
| `manual` | No | No | Monitoring only; a human restarts the node in the hosting panel. |

**External restart report:** Docker Engine is the only adapter shipped here that
can start a completely stopped node (`POST /containers/{id}/start` /
`/restart`). A WispByte-hosted bot can be monitored, and can be restarted when
its process is online if it exposes a signed management endpoint, but a stopped
WispByte node must be restarted from the WispByte panel. The command says that
explicitly (`external_restart_unavailable`) rather than reporting a success that
did not happen. Adding another provider means writing one object with
`getStatus`, `getHealth`, `restart`, `supportsGracefulRestart` and
`supportsExternalRestart` (plus, optionally, `start`, `stop`, `getStats`,
`getLogs` and their capability flags) and passing it to
`createAdapterRegistry({ adapters: [...] })`.

A node whose health endpoint has not been configured yet is not reported as
offline. It is `Unknown`, with the missing field named by `nodeReadiness`.

## Security model

- **Support guild only.** `SUPPORT_GUILD_ID` is required and has no default. DMs
  and every other server are refused, including for the owner.
- **Never published globally.** One application command, `/bot`, is registered
  as a guild command in the support guild only, and on startup any stale global
  commands are explicitly cleared.
- **Owner-only registry changes.** `MANAGER_OWNER_IDS` controls `/bot register`
  and `/bot unregister`. Staff cannot register, remove or reconfigure a bot even
  if they can restart it.
- **Per-bot grants.** `MANAGER_STAFF_USER_IDS` / `MANAGER_STAFF_ROLE_IDS` are
  global grants. A bot's own `authorized_users` / `authorized_roles` apply to
  that bot only. `MANAGER_READONLY_USER_IDS` / `MANAGER_READONLY_ROLE_IDS` get
  read access to every bot (`list`, `info`, `status`, `stats`, `ping`, `nodes`,
  `logs`, `audit`) but can never operate.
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
- **Audit log access.** `/bot audit` is a staff command; a per-bot grant reads
  that bot's entries, a global grant or ownership reads all, and a read-only
  grant reads everything it is permitted to see. Rows contain the actor, guild,
  action, bot, node, outcome and a small non-secret detail object.
- **Ephemeral replies.** Every manager response is ephemeral, so even inside the
  support server it is visible only to the staff member who invoked it.

## Setup

1. Create a Discord application and bot for the manager. It is a **separate**
   application from the managed bots; do not reuse their tokens.
2. Invite it to the PrimeBot support server with the `applications.commands`
   and `bot` scopes. It needs no message-content intent — only `Guilds`, which
   is what slash commands require.
3. Point the manager at a Postgres database. `DATABASE_URL` (the application
   connection string) works because every manager table is namespaced
   `manager_*`; set `MANAGER_DATABASE_URL` only if you want the manager on its
   own database. Tables are created lazily on first boot:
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

   On startup the manager clears global application commands, registers one
   guild command `/bot` (with its subcommands) in `SUPPORT_GUILD_ID`, and prints
   the adapter capability report, including the WispByte refusal.

### Environment

| Variable | Required | Purpose |
| --- | --- | --- |
| `MANAGER_BOT_TOKEN` | yes | The manager application's bot token |
| `SUPPORT_GUILD_ID` | yes | The only guild where commands may run |
| `MANAGER_DATABASE_URL` | no¹ | Manager's own Postgres database; overrides `DATABASE_URL` when set |
| `DATABASE_URL` | no¹ | The application Postgres connection string, used when `MANAGER_DATABASE_URL` is unset (manager tables are `manager_*`) |
| `MANAGER_ENCRYPTION_KEY` | yes | 32-byte hex/base64 key (or a stable passphrase, hashed once) |
| `MANAGER_OWNER_IDS` | yes | Comma-separated Discord user ids allowed to register/remove bots |
| `MANAGER_STAFF_USER_IDS` | no | Comma-separated user ids granted operate + read on every bot |
| `MANAGER_STAFF_ROLE_IDS` | no | Comma-separated role ids granted the same |
| `MANAGER_READONLY_USER_IDS` | no | Comma-separated user ids with read-only access to every bot |
| `MANAGER_READONLY_ROLE_IDS` | no | Comma-separated role ids granted read-only access |
| `MANAGER_RESTART_COOLDOWN_SECONDS` | no | Default cooldown, `60` |
| `MANAGER_HEALTH_TIMEOUT_MS` | no | Health probe timeout, `5000` |
| `MANAGER_RECOVERY_TIMEOUT_MS` | no | How long to wait for recovery, `180000` |
| `MANAGER_RECOVERY_POLL_MS` | no | Recovery poll interval, `5000` |
| `MANAGER_CONFIRMATION_TTL_MS` | no | Confirmation lifetime, `120000` |
| `MANAGER_ALERT_CHANNEL_ID` | no | Support channel that also receives restart/reset failures (including recovery timeouts); `allowed_mentions` is pinned off |
| `MANAGER_STATUS_CONCURRENCY` | no | How many nodes `/bot list` probes at once, `4` |
| `NEON_API_KEY` | no² | Neon API key; enables measured `consumption_history` usage for Neon-hosted databases (`/bot db usage`) |
| `NEON_PROJECT_IDS` | no | Comma-separated Neon project ids; unset means the whole organization |
| `NEON_ORG_ID` | no | Narrow the org-wide Neon usage read to one organization |
| `MANAGER_NEON_QUOTA` | no | Operator-set monthly compute-hour ceiling for Neon databases, used only for threshold/projection warnings (an estimate, never a provider claim) |

¹ Exactly one of `DATABASE_URL` or `MANAGER_DATABASE_URL` is required.
² `NEON_*` is only read by the manager when a registered node carries a Neon
connection string credential.

### Database usage and optimization

`/bot db` runs read-only diagnostics against every database a bot uses: the
encrypted per-node `databaseUrl` credential when one is set, otherwise the
manager's own connection. A node's database is therefore discovered from the
registry — never hardcoded, and never named in a Discord option.

- **Provider detection** — a `neon.tech` connection string is treated as Neon;
  everything else is generic Postgres.
- **Usage** — Neon usage comes from the documented
  `consumption_history/v2` endpoint when `NEON_API_KEY` is set, measured
  compute/storage/transfer only. Generic Postgres has no provider quota, so the
  view reports measured SQL activity and marks any projection as an estimate;
  it never derives compute credits from SQL counts, and it never claims a
  remaining quota the provider does not expose.
- **Statistics** — native catalog views (`pg_stat_database`,
  `pg_stat_user_tables`, `pg_stat_user_indexes`, `pg_stat_activity`,
  `pg_database_size`): connections and idle share, transactions, cache-hit
  ratio, database size, long queries.
- **Optimize** — *diagnostics only*: sequential-scan and low-index heuristic
  candidates, least-used indexes and duplicate index candidates, long queries,
  idle connections. Every finding is a suggestion that must be verified against
  a query plan; no index is created, dropped or altered, and no row, table or
  column is ever deleted automatically.
- **Thresholds** — usage warnings at 50 / 70 / 85 / 95 % when a quota is
  configured, with an estimated month-end and exhaustion date (linear rate).

A connection string is a credential and is only ever stored encrypted under
`credentials.databaseUrl` (added by the CLI registration script). It is never
rendered: `publicBotView` strips credentials and the database embeds only ever
show names and numbers.

Nothing secret belongs in a tracked file. Changing `MANAGER_ENCRYPTION_KEY`
makes every stored node credential unreadable; rotate the credentials with it.

## Registering a bot

Metadata can be set from Discord; node URLs and credentials cannot. Discord
stores command payloads, so a credential typed as an option would be retained by
Discord and visible in the client.

```text
/bot register bot-name:primebot bot_name:PrimeBot \
  discord_application_id:123456789012345678 \
  hosting_provider:docker management_adapter:docker-engine \
  nodes:sn1,sn2,sn3 authorized_roles:777777777777777777 cooldown_seconds:90
```

Re-registering the same `bot-name` updates the metadata. Then apply node
configuration from a trusted machine:

```bash
DATABASE_URL='postgres://...' \
MANAGER_ENCRYPTION_KEY='...' \
  node manager/scripts/register-bot.mjs --file manager/registry.example.json
# (MANAGER_DATABASE_URL overrides DATABASE_URL when both are set.)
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

One guild command, `/bot`, with everything else as a subcommand. Autocomplete
for `bot-name` / `node-name` is a convenience, never a security boundary — the
service re-validates every pair. All replies are ephemeral, guild-only and
re-authorized on every interaction.

Read-only subcommands (`list`, `info`, `status`, `stats`, `ping`, `nodes`,
`logs`, `audit`) are available to any grant that can see the bot, including
read-only moderators. Operational subcommands (`start`, `restart`, `reset`)
need an operate grant on that bot. Owner-only subcommands are
`register` / `unregister`.

| Subcommand | Who | Behaviour |
| --- | --- | --- |
| `/bot list` | any grant | A row per registered bot with its state summary. |
| `/bot info bot-name:<id>` | any grant | Bot details, nodes and readiness (missing health URL, container id, …). |
| `/bot status bot-name:<id>` | any grant for that bot | State, failure layer, identity verification, uptime and last check for every node. |
| `/bot stats bot-name:<id>` | any grant | Health-reported metrics plus live docker stats (CPU, memory) where the adapter exposes them; unreported fields are `N/A`. |
| `/bot ping bot-name:<id>` | any grant | Controller connectivity and gateway latency per node. |
| `/bot nodes bot-name:<id>` | any grant | Node-by-node state and last check. |
| `/bot logs bot-name:<id> [limit]` | any grant | Container logs tail from adapters that implement `getLogs`; honest `logs_unsupported` otherwise. |
| `/bot db overview bot-name:<id>` | any grant | Database health across the bot’s registered databases. |
| `/bot db stats bot-name:<id>` | any grant | Per-database performance statistics from native catalog views. |
| `/bot db usage bot-name:<id>` | any grant | Monthly usage and quota projection (measured only; estimates are labelled). |
| `/bot db optimize bot-name:<id>` | any grant | Non-destructive optimization diagnostics and suggestions (audited). |
| `/bot db report bot-name:<id>` | any grant | Combined usage, performance and optimization report (audited). |
| `/bot audit [bot-name] [limit]` | any grant | Recent operations and registry entries. |
| `/bot start bot-name:<id> node-name:<node>` | operate grant | Starts one stopped node through a provider adapter that supports external start; a no-op (`already_running`) when it is already online. |
| `/bot restart bot-name:<id> node-name:<node> [reason]` | operate grant | Probes the node, asks for confirmation, restarts gracefully if reachable or through an external adapter if stopped, waits for recovery, verifies identity, reports and audits. |
| `/bot reset bot-name:<id> node-name:<node> [reason]` | operate grant | Controlled stop-then-start through the hosting controller (stop remains applied if the start fails). |
| `/bot register …` | owner | Registers or updates bot metadata and node ids. |
| `/bot unregister bot-name:<id>` | owner | Confirmed removal. Audit history is kept. |

`restart` is strictly single-node, which is what keeps an active-active bot's
remaining shards serving. To take every node down and back up in order, run
`/bot start` or `/bot restart` per node; the controller waits for each node to
recover before you proceed (concurrency is never assumed below the operator).

The restart/reset algorithm is fixed:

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
`external_restart_unavailable`, `restart_failed`, `start_unsupported`,
`start_failed`, `reset_unsupported`, `stop_failed`, `recovery_timeout`,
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
nodes started only through an adapter (`start`), the WispByte refusal, reset
stop-then-start (and a failed stop aborting before any start), failed requests,
recovery timeouts, identity mismatch, unauthorized moderators and read-only
moderators, duplicate requests, cooldowns, confirmation ownership/replay, the
docker adapter's start/stop/stats/logs against a live fake daemon, guild and DM
rejection, and a manager that keeps answering while every managed node is
stopped.

The Postgres store test runs only when a scratch database is provided:

```bash
DATABASE_URL='postgres://...' node --test --test-force-exit tests/manager-store-postgres.test.mjs
# (or set MANAGER_DATABASE_URL instead; it wins over DATABASE_URL)
```
