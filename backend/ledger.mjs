import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const digest = key => createHash('sha256').update(key).digest('hex');
// No value means no limit: access is by invite, so quotas are opt-in.
const limit = value => {
  if (value == null) return Infinity;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > 1_000_000) throw Error('Invalid usage limit');
  return n;
};

export function openLedger(file = process.env.OPENHELP_DB ?? 'openhelp.db', env = process.env) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS invites (
      id INTEGER PRIMARY KEY, hash TEXT UNIQUE NOT NULL,
      created TEXT DEFAULT CURRENT_TIMESTAMP, revoked INTEGER DEFAULT 0,
      chats INTEGER, audio_minutes INTEGER
    );
    CREATE TABLE IF NOT EXISTS usage (
      invite INTEGER NOT NULL REFERENCES invites(id), month TEXT NOT NULL,
      ai INTEGER DEFAULT 0, seconds INTEGER DEFAULT 0, PRIMARY KEY(invite, month)
    );
  `);
  // Ledgers from before per-invite quotas.
  const columns = db.prepare('PRAGMA table_info(invites)').all().map(column => column.name);
  for (const name of ['chats', 'audio_minutes']) {
    if (!columns.includes(name)) db.exec('ALTER TABLE invites ADD COLUMN ' + name + ' INTEGER');
  }
  const standard = {
    ai: limit(env.INVITE_CHATS),
    seconds: limit(env.INVITE_AUDIO_MINUTES) * 60,
  };
  const total = {
    ai: limit(env.TOTAL_CHATS),
    seconds: limit(env.TOTAL_AUDIO_MINUTES) * 60,
  };
  const find = db.prepare('SELECT id FROM invites WHERE hash=? AND revoked=0');
  const lookup = db.prepare('SELECT * FROM usage WHERE invite=? AND month=?');
  const sum = db.prepare('SELECT sum(ai) ai,sum(seconds) seconds FROM usage WHERE month=?');
  const own = db.prepare('SELECT chats,audio_minutes,revoked FROM invites WHERE id=?');
  const perKey = invite => ({
    ai: invite?.chats ?? standard.ai,
    seconds: invite?.audio_minutes ? invite.audio_minutes * 60 : standard.seconds,
  });
  // undefined leaves a quota alone, null returns it to the default.
  const custom = value => value == null ? value : limit(value);
  const add = db.prepare(`INSERT INTO usage (invite,month,ai,seconds) VALUES(?,?,?,?)
    ON CONFLICT(invite,month) DO UPDATE SET ai=ai+excluded.ai,seconds=seconds+excluded.seconds`);
  function month() { return new Date().toISOString().slice(0, 7); }

  return {
    issue({ chats, audioMinutes } = {}) {
      const key = 'openhelp_sk_' + randomBytes(32).toString('base64url');
      const { lastInsertRowid: id } = db.prepare('INSERT INTO invites (hash,chats,audio_minutes) VALUES (?,?,?)')
        .run(digest(key), custom(chats) ?? null, custom(audioMinutes) ?? null);
      return { id, key };
    },
    setLimits(id, { chats, audioMinutes }) {
      const [ai, minutes] = [custom(chats), custom(audioMinutes)];
      const current = own.get(id);
      if (!current) return false;
      db.prepare('UPDATE invites SET chats=?,audio_minutes=? WHERE id=?').run(
        ai === undefined ? current.chats : ai, minutes === undefined ? current.audio_minutes : minutes, id);
      return true;
    },
    revoke(id) { return db.prepare('UPDATE invites SET revoked=1 WHERE id=?').run(id).changes === 1; },
    authenticate(key) {
      if (typeof key !== 'string' || !/^openhelp_sk_[\w-]{43}$/.test(key)) return null;
      return find.get(digest(key))?.id ?? null;
    },
    // Reserve before contacting a metered provider. Each new or ongoing audio
    // stream reserves a 15-second slice, including the minimum billable startup.
    // Background work stops at 80% so a quota never runs out on it mid-interview.
    reserve(id, kind, { background = false } = {}) {
      const period = month();
      const amount = kind === 'ai' ? 1 : 15;
      const share = background ? 0.8 : 1;
      db.exec('BEGIN IMMEDIATE');
      let committed = false;
      try {
        const invite = own.get(id);
        if (!invite || invite.revoked) return false;
        const current = lookup.get(id, period);
        if ((current?.[kind] ?? 0) + amount > perKey(invite)[kind] * share ||
            (sum.get(period)[kind] ?? 0) + amount > total[kind] * share) return false;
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
      const mine = perKey(own.get(id));
      const bucket = kind => {
        const used = current?.[kind] ?? 0;
        const remaining = Math.max(0, Math.min(mine[kind] - used, total[kind] - (global[kind] ?? 0)));
        // JSON has no Infinity: null means no limit.
        if (remaining === Infinity) return { used, limit: null, remaining: null };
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
