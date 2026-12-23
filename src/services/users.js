/**
 * Tracks which users have opened a private chat with the bot (/start). Only these users can
 * receive private approval requests — Telegram does not allow bots to message users first.
 */
export function createUserService({ db }) {
  return {
    async registerPrivateStart(user) {
      await db.query(
        `insert into users (id, first_name, last_name, username, private_chat_open, last_start_at)
         values ($1, $2, $3, $4, true, now())
         on conflict (id) do update set
           first_name = excluded.first_name,
           last_name = excluded.last_name,
           username = excluded.username,
           private_chat_open = true,
           last_start_at = now(),
           updated_at = now()`,
        [user.id, user.first_name ?? null, user.last_name ?? null, user.username ?? null],
      );
    },

    get(userId) {
      return db.one('select * from users where id = $1', [userId]);
    },

    /** Called when Telegram rejects a private message (user blocked the bot / deleted account). */
    async markUnreachable(userId) {
      await db.query('update users set private_chat_open = false, updated_at = now() where id = $1', [userId]);
    },

    /** Subset of `userIds` that can currently receive private messages (order preserved). */
    async filterReachable(userIds) {
      if (!userIds.length) return [];
      const rows = await db.query('select id from users where id = any($1::bigint[]) and private_chat_open', [userIds]);
      const reachable = new Set(rows.map((r) => r.id));
      return userIds.filter((id) => reachable.has(id));
    },
  };
}
