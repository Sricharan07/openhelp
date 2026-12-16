import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const digest = key => createHash('sha256').update(key).digest('hex');
const limit = (value, fallback) => {
  const n = Number(value ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1 || n > 1_000_000) throw Error('Invalid usage limit');
  return n;
};

export function openLedger(file = process.env.OPENHELP_DB ?? 'openhelp.db', env = process.env) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS invites (
      id INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL,
      created TEXT DEFAULT CURRENT_TIMESTAMP, revoked INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS usage (
      invite INTEGER NOT NULL REFERENCES invites(id), month TEXT NOT NULL,
      ai INTEGER DEFAULT 0, seconds INTEGER DEFAULT 0, PRIMARY KEY(invite, month)
    );
  `);
  const perKey = {
    ai: limit(env.INVITE_CHATS, 200),
    seconds: limit(env.INVITE_AUDIO_MINUTES, 180) * 60,
  };
  const total = {
    ai: limit(env.TOTAL_CHATS, 1000),
    seconds: limit(env.TOTAL_AUDIO_MINUTES, 600) * 60,
  };
  const find = db.prepare('SELECT id FROM invites WHERE hash=? AND revoked=0');
  const lookup = db.prepare('SELECT * FROM usage WHERE invite=? AND month=?');
  const sum = db.prepare('SELECT sum(ai) ai,sum(seconds) seconds FROM usage WHERE month=?');
  const active = db.prepare('SELECT id FROM invites WHERE id=? AND revoked=0');
  const add = db.prepare(`INSERT INTO usage (invite,month,ai,seconds) VALUES(?,?,?,?)
    ON CONFLICT(invite,month) DO UPDATE SET ai=ai+excluded.ai,seconds=seconds+excluded.seconds`);
  function month() { return new Date().toISOString().slice(0, 7); }

  return {
    issue() {
      const key = 'openhelp_sk_' + randomBytes(32).toString('base64url');
      const { lastInsertRowid: id } = db.prepare('INSERT INTO invites (hash) VALUES (?)').run(digest(key));
      return { id, key };
    },
    revoke(id) { return db.prepare('UPDATE invites SET revoked=1 WHERE id=?').run(id).changes === 1; },
    authenticate(key) {
      if (typeof key !== 'string' || !/^openhelp_sk_[\w-]{43}$/.test(key)) return null;
      return find.get(digest(key))?.id ?? null;
    },
    // Reserve before contacting a metered provider. Each new or ongoing audio
    // stream reserves a 15-second slice, including the minimum billable startup.
    reserve(id, kind) {
      const period = month();
      const amount = kind === 'ai' ? 1 : 15;
      db.exec('BEGIN IMMEDIATE');
      let committed = false;
      try {
        if (!active.get(id)) return false;
        const current = lookup.get(id, period);
        if ((current?.[kind] ?? 0) + amount > perKey[kind] ||
            (sum.get(period)[kind] ?? 0) + amount > total[kind]) return false;
        add.run(id, period, kind === 'ai' ? 1 : 0, kind === 'seconds' ? 15 : 0);
        db.exec('COMMIT');
        committed = true;
        return true;
      } finally {
        if (!committed) db.exec('ROLLBACK');
      }
    },
    usage(id) {
      const period = month();
      const current = lookup.get(id, period);
      const global = sum.get(period);
      const bucket = kind => {
        const used = current?.[kind] ?? 0;
        const remaining = Math.max(0, Math.min(perKey[kind] - used, total[kind] - (global[kind] ?? 0)));
        return { used, limit: used + remaining, remaining };
      };
      const next = new Date(period + '-01T00:00:00Z');
      next.setUTCMonth(next.getUTCMonth() + 1);
      return { ok: true, plan: 'pilot', quota: {
        ai: bucket('ai'), transcription: bucket('seconds'), search: { used: 0, limit: 0, remaining: 0 },
        resets_at: next.toISOString(),
      }};
    },
    close() { db.close(); },
  };
}
