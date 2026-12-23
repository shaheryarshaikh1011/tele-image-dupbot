export const DEFAULT_GROUP_SETTINGS = Object.freeze({
  sensitivity: 'balanced', // strict | balanced | lenient
  groupNotices: true, // post a notice (with Delete/Keep buttons) in the group itself
  privateNotices: true, // DM approval requests to admins who started the bot
});

export const SETUP_STATUS = Object.freeze({
  needsAdminRights: 'needs_admin_rights',
  needsOwnerSetup: 'needs_owner_setup',
  ready: 'ready',
});

// camelCase patch keys accepted by update()/upsertFromChat() → column names
const COLUMNS = {
  title: 'title',
  username: 'username',
  type: 'type',
  active: 'active',
  enabled: 'enabled',
  setupStatus: 'setup_status',
  botIsAdmin: 'bot_is_admin',
  botCanDelete: 'bot_can_delete',
  addedBy: 'added_by',
  addedAt: 'added_at',
  setupBy: 'setup_by',
  setupAt: 'setup_at',
  removedAt: 'removed_at',
};

function toColumns(patch) {
  const cols = [];
  const values = [];
  for (const [key, value] of Object.entries(patch)) {
    const col = COLUMNS[key];
    if (!col) throw new Error(`Unknown group field ${key}`);
    cols.push(col);
    values.push(value);
  }
  return { cols, values };
}

/**
 * Per-group state. Every group is isolated: its own toggle, settings, fingerprints, approvals and audit trail.
 */
export function createGroupService({ db }) {
  async function get(chatId) {
    const row = await db.one('select * from groups where id = $1', [chatId]);
    if (!row) return null;
    return { ...row, settings: { ...DEFAULT_GROUP_SETTINGS, ...(row.settings ?? {}) } };
  }

  async function update(chatId, patch) {
    const { cols, values } = toColumns(patch);
    if (cols.length) {
      const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
      await db.query(`update groups set ${sets}, updated_at = now() where id = $1`, [chatId, ...values]);
    }
    return get(chatId);
  }

  return {
    get,
    update,

    /** Create or refresh a group record from a Telegram chat object. New groups start disabled. */
    async upsertFromChat(chat, patch = {}) {
      const { cols, values } = toColumns({ title: chat.title ?? null, username: chat.username ?? null, type: chat.type, ...patch });
      const params = cols.map((_c, i) => `$${i + 2}`).join(', ');
      const updates = cols.map((c) => `${c} = excluded.${c}`).join(', ');
      await db.query(
        `insert into groups (id, ${cols.join(', ')}) values ($1, ${params})
         on conflict (id) do update set ${updates}, updated_at = now()`,
        [chat.id, ...values],
      );
      return get(chat.id);
    },

    async setEnabled(chatId, enabled, actorId) {
      await db.query(
        enabled
          ? 'update groups set enabled = true, enabled_by = $2, enabled_at = now(), updated_at = now() where id = $1'
          : 'update groups set enabled = false, disabled_by = $2, disabled_at = now(), updated_at = now() where id = $1',
        [chatId, actorId ?? null],
      );
      return get(chatId);
    },

    async updateSetting(chatId, key, value) {
      if (!(key in DEFAULT_GROUP_SETTINGS)) throw new Error(`Unknown setting ${key}`);
      await db.query(
        `update groups set settings = settings || jsonb_build_object($2::text, $3::jsonb), updated_at = now() where id = $1`,
        [chatId, key, JSON.stringify(value)],
      );
      return get(chatId);
    },

    /**
     * A basic group upgraded to a supergroup gets a new chat id. Move all group-scoped data so the
     * group keeps its settings and history. Runs in one transaction.
     */
    async migrate(oldId, newId) {
      const client = await db.pool.connect();
      try {
        await client.query('begin');
        await client.query(
          `insert into groups (id, title, username, type, active, enabled, setup_status, bot_is_admin, bot_can_delete,
                               settings, added_by, added_at, setup_by, setup_at, enabled_by, enabled_at, migrated_from, created_at)
           select $2, title, username, 'supergroup', active, enabled, setup_status, bot_is_admin, bot_can_delete,
                  settings, added_by, added_at, setup_by, setup_at, enabled_by, enabled_at, $1, created_at
           from groups where id = $1
           on conflict (id) do update set
             enabled = excluded.enabled, settings = excluded.settings, setup_status = excluded.setup_status,
             migrated_from = excluded.migrated_from, updated_at = now()`,
          [oldId, newId],
        );
        await client.query('delete from groups where id = $1', [oldId]);
        // Message ids restart in the new supergroup, so old fingerprints can no longer link to their
        // messages. Keep them for matching under negative ids (which never collide with real ones).
        await client.query(
          `update media_fingerprints
             set group_id = $2, message_id = -abs(message_id), message_id_before_migration = message_id, migrated_from = $1
           where group_id = $1`,
          [oldId, newId],
        );
        await client.query('update audit_logs set group_id = $2 where group_id = $1', [oldId, newId]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
  };
}
