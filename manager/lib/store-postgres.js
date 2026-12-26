/**
 * Postgres implementation of the management store.
 *
 * This database is the manager's own (`MANAGER_DATABASE_URL`). It is not the
 * ProjectHub application database and not any managed bot's database, so the
 * manager keeps working when every managed bot is offline and nothing it stores
 * can collide with a bot's own tables.
 *
 * Node credentials are sealed with AES-256-GCM before the insert; the column
 * holds ciphertext only. Audit rows never contain credentials, URLs or request
 * headers, so a read of that table is safe to hand to support staff.
 */
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { normalizeDatabaseUrl, sslOptionForUrl } from '../../api/_lib/db-url.js';
import { DuplicateOperationError, isActiveState } from './store-memory.js';

function iso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapBot(row) {
  if (!row) return null;
  return {
    botId: row.bot_id,
    botName: row.bot_name,
    discordApplicationId: row.discord_application_id,
    hostingProvider: row.hosting_provider,
    managementAdapter: row.management_adapter,
    enabled: row.enabled,
    cooldownSeconds: row.cooldown_seconds,
    authorizedUserIds: row.authorized_user_ids || [],
    authorizedRoleIds: row.authorized_role_ids || [],
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapOperation(row) {
  if (!row) return null;
  return {
    id: row.id,
    botId: row.bot_id,
    nodeId: row.node_id,
    scope: row.scope,
    action: row.action,
    state: row.state,
    requestedBy: row.requested_by,
    requestedByTag: row.requested_by_tag,
    guildId: row.guild_id,
    reason: row.reason,
    mechanism: row.mechanism,
    code: row.code,
    result: row.result || null,
    createdAt: iso(row.created_at),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
  };
}

function mapAudit(row) {
  return {
    id: row.id,
    at: iso(row.at),
    actorId: row.actor_id,
    actorTag: row.actor_tag,
    guildId: row.guild_id,
    action: row.action,
    botId: row.bot_id,
    nodeId: row.node_id,
    outcome: row.outcome,
    code: row.code,
    detail: row.detail || null,
  };
}

function mapConfirmation(row) {
  return {
    jti: row.jti,
    actorId: row.actor_id,
    guildId: row.guild_id,
    action: row.action,
    botId: row.bot_id,
    nodeId: row.node_id,
    reason: row.reason,
    expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at),
  };
}

export function createPostgresStore({ databaseUrl, secretBox, clock = () => new Date() }) {
  if (!databaseUrl) throw new Error('createPostgresStore requires a database URL');
  if (!secretBox) throw new Error('createPostgresStore requires a secretBox');

  const sql = postgres(normalizeDatabaseUrl(databaseUrl), {
    ssl: sslOptionForUrl(databaseUrl),
    max: 5,
    // The lazy schema uses CREATE ... IF NOT EXISTS on every boot, which
    // Postgres answers with NOTICE blocks. They are expected, not warnings, and
    // postgres.js prints notices to stdout by default.
    onnotice: () => {},
  });
  const stamp = () => new Date(clock()).toISOString();
  let schemaReady = null;

  function ensureSchema() {
    schemaReady ||= (async () => {
      try {
        await sql`
          CREATE TABLE IF NOT EXISTS manager_bots (
            bot_id text PRIMARY KEY,
            bot_name text NOT NULL,
            discord_application_id text NOT NULL,
            hosting_provider text NOT NULL,
            management_adapter text NOT NULL,
            enabled boolean NOT NULL DEFAULT true,
            cooldown_seconds integer NOT NULL DEFAULT 60,
            authorized_user_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
            authorized_role_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
          )
        `;
        await sql`
          CREATE TABLE IF NOT EXISTS manager_nodes (
            bot_id text NOT NULL REFERENCES manager_bots(bot_id) ON DELETE CASCADE,
            node_id text NOT NULL,
            adapter text,
            config jsonb NOT NULL DEFAULT '{}'::jsonb,
            credentials_encrypted text,
            position integer NOT NULL DEFAULT 0,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (bot_id, node_id)
          )
        `;
        await sql`
          CREATE TABLE IF NOT EXISTS manager_operations (
            id text PRIMARY KEY,
            bot_id text NOT NULL,
            node_id text,
            scope text NOT NULL DEFAULT 'node',
            action text NOT NULL DEFAULT 'restart',
            state text NOT NULL,
            requested_by text,
            requested_by_tag text,
            guild_id text,
            reason text,
            mechanism text,
            code text,
            result jsonb,
            created_at timestamptz NOT NULL DEFAULT now(),
            started_at timestamptz,
            finished_at timestamptz
          )
        `;
        // One active root operation per bot. Child rows of a restart-all batch
        // are exempt: the parent is the lock, and the children are each node's
        // own record.
        await sql`
          CREATE UNIQUE INDEX IF NOT EXISTS manager_operations_single_active
            ON manager_operations (bot_id)
            WHERE state IN ('pending', 'running') AND scope <> 'child'
        `;
        await sql`
          CREATE TABLE IF NOT EXISTS manager_node_status (
            bot_id text NOT NULL,
            node_id text NOT NULL,
            state text NOT NULL,
            layer text,
            detail text,
            identity_verified boolean NOT NULL DEFAULT false,
            identity_state text,
            checked_at timestamptz NOT NULL,
            online_since timestamptz,
            last_online_at timestamptz,
            PRIMARY KEY (bot_id, node_id)
          )
        `;
        await sql`
          CREATE TABLE IF NOT EXISTS manager_audit_log (
            id text PRIMARY KEY,
            at timestamptz NOT NULL DEFAULT now(),
            actor_id text,
            actor_tag text,
            guild_id text,
            action text NOT NULL,
            bot_id text,
            node_id text,
            outcome text NOT NULL,
            code text,
            detail jsonb
          )
        `;
        await sql`CREATE INDEX IF NOT EXISTS manager_audit_bot_at ON manager_audit_log (bot_id, at DESC)`;
        await sql`
          CREATE TABLE IF NOT EXISTS manager_confirmations (
            jti text PRIMARY KEY,
            actor_id text NOT NULL,
            guild_id text NOT NULL,
            action text NOT NULL,
            bot_id text,
            node_id text,
            reason text,
            expires_at timestamptz NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now()
          )
        `;
      } catch (error) {
        schemaReady = null;
        throw error;
      }
    })();
    return schemaReady;
  }

  function assemble(botRow, nodeRows) {
    const bot = mapBot(botRow);
    bot.nodes = nodeRows.map((row) => ({
      botId: row.bot_id,
      nodeId: row.node_id,
      adapter: row.adapter,
      config: row.config || {},
      position: row.position,
      credentials: secretBox.open(row.credentials_encrypted) || {},
    }));
    return bot;
  }

  const store = {
    backend: 'postgres',

    ensureSchema,

    async upsertBot(record) {
      await ensureSchema();
      const at = stamp();
      await sql.begin(async (tx) => {
        await tx`
          INSERT INTO manager_bots (
            bot_id, bot_name, discord_application_id, hosting_provider, management_adapter,
            enabled, cooldown_seconds, authorized_user_ids, authorized_role_ids, updated_at
          ) VALUES (
            ${record.botId}, ${record.botName}, ${record.discordApplicationId}, ${record.hostingProvider}, ${record.managementAdapter},
            ${record.enabled !== false}, ${Number(record.cooldownSeconds ?? 60)},
            ${tx.json(record.authorizedUserIds || [])}, ${tx.json(record.authorizedRoleIds || [])}, ${at}
          )
          ON CONFLICT (bot_id) DO UPDATE SET
            bot_name = EXCLUDED.bot_name,
            discord_application_id = EXCLUDED.discord_application_id,
            hosting_provider = EXCLUDED.hosting_provider,
            management_adapter = EXCLUDED.management_adapter,
            enabled = EXCLUDED.enabled,
            cooldown_seconds = EXCLUDED.cooldown_seconds,
            authorized_user_ids = EXCLUDED.authorized_user_ids,
            authorized_role_ids = EXCLUDED.authorized_role_ids,
            updated_at = EXCLUDED.updated_at
        `;
        // Nodes are replaced wholesale inside the transaction: the registry is
        // the source of truth for them, and a removed node must disappear.
        await tx`DELETE FROM manager_nodes WHERE bot_id = ${record.botId}`;
        for (const [index, node] of (record.nodes || []).entries()) {
          await tx`
            INSERT INTO manager_nodes (bot_id, node_id, adapter, config, credentials_encrypted, position, updated_at)
            VALUES (
              ${record.botId}, ${node.nodeId}, ${node.adapter || null},
              ${tx.json(node.config || {})}, ${secretBox.seal(node.credentials || null)},
              ${Number.isFinite(node.position) ? node.position : index}, ${at}
            )
          `;
        }
      });
      return store.getBot(record.botId);
    },

    async getBot(botId) {
      await ensureSchema();
      const [botRow] = await sql`SELECT * FROM manager_bots WHERE bot_id = ${String(botId)} LIMIT 1`;
      if (!botRow) return null;
      const nodeRows = await sql`
        SELECT * FROM manager_nodes WHERE bot_id = ${String(botId)} ORDER BY position ASC, node_id ASC
      `;
      return assemble(botRow, nodeRows);
    },

    async listBots() {
      await ensureSchema();
      const botRows = await sql`SELECT * FROM manager_bots ORDER BY bot_id ASC`;
      if (!botRows.length) return [];
      const nodeRows = await sql`SELECT * FROM manager_nodes ORDER BY position ASC, node_id ASC`;
      const byBot = new Map();
      for (const row of nodeRows) {
        if (!byBot.has(row.bot_id)) byBot.set(row.bot_id, []);
        byBot.get(row.bot_id).push(row);
      }
      return botRows.map((row) => assemble(row, byBot.get(row.bot_id) || []));
    },

    /** The sealed credentials row, so a test can prove encryption at rest. */
    async rawBotCredentials(botId, nodeId) {
      await ensureSchema();
      const [row] = await sql`
        SELECT credentials_encrypted FROM manager_nodes
        WHERE bot_id = ${String(botId)} AND node_id = ${String(nodeId)} LIMIT 1
      `;
      return row?.credentials_encrypted || null;
    },

    async removeBot(botId) {
      await ensureSchema();
      const id = String(botId);
      const deleted = await sql`DELETE FROM manager_bots WHERE bot_id = ${id} RETURNING bot_id`;
      await sql`DELETE FROM manager_node_status WHERE bot_id = ${id}`;
      return deleted.length > 0;
    },

    async createOperations(entries = []) {
      await ensureSchema();
      const list = entries.map((entry) => ({
        id: entry.id || randomUUID(),
        botId: entry.botId,
        nodeId: entry.nodeId ?? null,
        scope: entry.scope || 'node',
        action: entry.action || 'restart',
        state: entry.state || 'pending',
        requestedBy: entry.requestedBy || null,
        requestedByTag: entry.requestedByTag || null,
        guildId: entry.guildId || null,
        reason: entry.reason || null,
        createdAt: entry.createdAt || stamp(),
      }));

      try {
        await sql.begin(async (tx) => {
          for (const entry of list) {
            if (entry.scope === 'child') continue;
            const active = await tx`
              SELECT * FROM manager_operations
              WHERE bot_id = ${entry.botId} AND state IN ('pending', 'running') AND scope <> 'child'
            `;
            if (active.length) throw new DuplicateOperationError(active.map(mapOperation));
          }
          for (const entry of list) {
            await tx`
              INSERT INTO manager_operations (
                id, bot_id, node_id, scope, action, state,
                requested_by, requested_by_tag, guild_id, reason, created_at
              ) VALUES (
                ${entry.id}, ${entry.botId}, ${entry.nodeId}, ${entry.scope}, ${entry.action}, ${entry.state},
                ${entry.requestedBy}, ${entry.requestedByTag}, ${entry.guildId}, ${entry.reason}, ${entry.createdAt}
              )
            `;
          }
        });
      } catch (error) {
        if (error?.code === '23505') {
          const active = await store.findActiveOperationsForBot(list[0]?.botId);
          throw new DuplicateOperationError(active);
        }
        throw error;
      }

      return store.listOperationsByIds(list.map((entry) => entry.id));
    },

    async listOperationsByIds(ids = []) {
      if (!ids.length) return [];
      const rows = await sql`SELECT * FROM manager_operations WHERE id IN ${sql(ids)}`;
      return rows.map(mapOperation);
    },

    async markOperationRunning(operationId) {
      await ensureSchema();
      const rows = await sql`
        UPDATE manager_operations SET state = 'running', started_at = ${stamp()}
        WHERE id = ${String(operationId)} RETURNING *
      `;
      return mapOperation(rows[0]);
    },

    async completeOperation(operationId, patch = {}) {
      await ensureSchema();
      const rows = await sql`
        UPDATE manager_operations SET
          state = ${patch.state || 'failed'},
          code = ${patch.code || null},
          mechanism = ${patch.mechanism || null},
          result = ${patch.result ? sql.json(patch.result) : null},
          finished_at = ${stamp()}
        WHERE id = ${String(operationId)} RETURNING *
      `;
      return mapOperation(rows[0]);
    },

    async findActiveOperationsForBot(botId) {
      await ensureSchema();
      const rows = await sql`
        SELECT * FROM manager_operations
        WHERE bot_id = ${String(botId)} AND state IN ('pending', 'running') AND scope <> 'child'
        ORDER BY created_at ASC
      `;
      return rows.map(mapOperation).filter((operation) => isActiveState(operation.state));
    },

    async lastCompletedOperation(botId, nodeId = null) {
      await ensureSchema();
      const rows = nodeId == null
        ? await sql`
            SELECT * FROM manager_operations
            WHERE bot_id = ${String(botId)} AND state IN ('succeeded', 'failed')
            ORDER BY finished_at DESC NULLS LAST LIMIT 1
          `
        : await sql`
            SELECT * FROM manager_operations
            WHERE bot_id = ${String(botId)} AND node_id = ${String(nodeId)} AND state IN ('succeeded', 'failed')
            ORDER BY finished_at DESC NULLS LAST LIMIT 1
          `;
      return mapOperation(rows[0]);
    },

    async listOperations({ botId = null, limit = 20 } = {}) {
      await ensureSchema();
      const rows = botId
        ? await sql`SELECT * FROM manager_operations WHERE bot_id = ${String(botId)} ORDER BY created_at DESC LIMIT ${limit}`
        : await sql`SELECT * FROM manager_operations ORDER BY created_at DESC LIMIT ${limit}`;
      return rows.map(mapOperation);
    },

    async saveNodeStatus(record) {
      await ensureSchema();
      const checkedAt = record.checkedAt || stamp();
      const online = record.state === 'online';
      const rows = await sql`
        INSERT INTO manager_node_status (
          bot_id, node_id, state, layer, detail, identity_verified, identity_state,
          checked_at, online_since, last_online_at
        ) VALUES (
          ${record.botId}, ${record.nodeId}, ${record.state || 'unknown'}, ${record.layer || 'none'},
          ${record.detail || null}, ${Boolean(record.identityVerified)}, ${record.identityState || null},
          ${checkedAt}, ${online ? checkedAt : null}, ${online ? checkedAt : null}
        )
        ON CONFLICT (bot_id, node_id) DO UPDATE SET
          state = EXCLUDED.state,
          layer = EXCLUDED.layer,
          detail = EXCLUDED.detail,
          identity_verified = EXCLUDED.identity_verified,
          identity_state = EXCLUDED.identity_state,
          checked_at = EXCLUDED.checked_at,
          online_since = CASE
            WHEN EXCLUDED.state = 'online' THEN COALESCE(manager_node_status.online_since, EXCLUDED.checked_at)
            ELSE NULL
          END,
          last_online_at = CASE
            WHEN EXCLUDED.state = 'online' THEN EXCLUDED.checked_at
            ELSE manager_node_status.last_online_at
          END
        RETURNING *
      `;
      return mapNodeStatus(rows[0]);
    },

    async getNodeStatus(botId, nodeId) {
      await ensureSchema();
      const [row] = await sql`
        SELECT * FROM manager_node_status WHERE bot_id = ${String(botId)} AND node_id = ${String(nodeId)} LIMIT 1
      `;
      return mapNodeStatus(row);
    },

    async listNodeStatuses(botId) {
      await ensureSchema();
      const rows = await sql`SELECT * FROM manager_node_status WHERE bot_id = ${String(botId)} ORDER BY node_id ASC`;
      return rows.map(mapNodeStatus);
    },

    async recordAudit(entry = {}) {
      await ensureSchema();
      const [row] = await sql`
        INSERT INTO manager_audit_log (
          id, at, actor_id, actor_tag, guild_id, action, bot_id, node_id, outcome, code, detail
        ) VALUES (
          ${entry.id || randomUUID()}, ${entry.at || stamp()}, ${entry.actorId || null}, ${entry.actorTag || null},
          ${entry.guildId || null}, ${entry.action}, ${entry.botId || null}, ${entry.nodeId || null},
          ${entry.outcome}, ${entry.code || null}, ${entry.detail ? sql.json(entry.detail) : null}
        ) RETURNING *
      `;
      return mapAudit(row);
    },

    async listAudit({ botId = null, limit = 25 } = {}) {
      await ensureSchema();
      const rows = botId
        ? await sql`SELECT * FROM manager_audit_log WHERE bot_id = ${String(botId)} ORDER BY at DESC LIMIT ${limit}`
        : await sql`SELECT * FROM manager_audit_log ORDER BY at DESC LIMIT ${limit}`;
      return rows.map(mapAudit);
    },

    async createConfirmation(record) {
      await ensureSchema();
      const [row] = await sql`
        INSERT INTO manager_confirmations (
          jti, actor_id, guild_id, action, bot_id, node_id, reason, expires_at
        ) VALUES (
          ${record.jti || randomUUID()}, ${String(record.actorId)}, ${String(record.guildId)}, ${record.action || 'restart'},
          ${record.botId || null}, ${record.nodeId || null}, ${record.reason || null}, ${record.expiresAt}
        ) RETURNING *
      `;
      return mapConfirmation(row);
    },

    /**
     * Reads a confirmation without consuming it.
     *
     * The interaction handler uses this to refuse a press by the wrong member
     * *before* deferring, so a stranger clicking Confirm cannot overwrite or
     * disable the requester's prompt.
     */
    async peekConfirmation(jti) {
      await ensureSchema();
      const [row] = await sql`SELECT * FROM manager_confirmations WHERE jti = ${String(jti)} LIMIT 1`;
      return mapConfirmation(row);
    },

    async consumeConfirmation(jti, { actorId, guildId, now = Date.now() } = {}) {
      await ensureSchema();
      return sql.begin(async (tx) => {
        const [row] = await tx`SELECT * FROM manager_confirmations WHERE jti = ${String(jti)} FOR UPDATE`;
        if (!row) return { ok: false, reason: 'unknown_confirmation', record: null };
        if (new Date(row.expires_at).getTime() <= Number(now)) {
          await tx`DELETE FROM manager_confirmations WHERE jti = ${String(jti)}`;
          return { ok: false, reason: 'expired_confirmation', record: null };
        }
        if (String(row.actor_id) !== String(actorId)) return { ok: false, reason: 'wrong_actor', record: null };
        if (String(row.guild_id) !== String(guildId)) return { ok: false, reason: 'wrong_guild', record: null };
        await tx`DELETE FROM manager_confirmations WHERE jti = ${String(jti)}`;
        return { ok: true, reason: null, record: mapConfirmation(row) };
      });
    },

    async close() {
      await sql.end({ timeout: 5 });
    },
  };

  function mapNodeStatus(row) {
    if (!row) return null;
    return {
      botId: row.bot_id,
      nodeId: row.node_id,
      state: row.state,
      layer: row.layer,
      detail: row.detail,
      identityVerified: row.identity_verified,
      identityState: row.identity_state,
      checkedAt: iso(row.checked_at),
      onlineSince: iso(row.online_since),
      lastOnlineAt: iso(row.last_online_at),
    };
  }

  return store;
}
