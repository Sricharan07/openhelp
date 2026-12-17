// The packaged better-sqlite3 is built for Electron and cannot load under plain `node --test`.
// This gives DatabaseManager the same calls on Node's own SQLite, so a test can use the real
// database file, schema and migrations. Test-only; nothing in the app loads it.
const { DatabaseSync } = require('node:sqlite');

module.exports = class Database {
  constructor(file) { this.db = new DatabaseSync(file); this.depth = 0; }
  prepare(sql) {
    const statement = this.db.prepare(sql);
    let pluck = false;
    const value = (row) => (pluck && row ? Object.values(row)[0] : row);
    const self = {
      run: (...args) => statement.run(...args),
      get: (...args) => value(statement.get(...args)),
      all: (...args) => statement.all(...args).map(value),
      iterate: (...args) => statement.iterate(...args),
      pluck: () => { pluck = true; return self; },
    };
    return self;
  }
  exec(sql) { this.db.exec(sql); return this; }
  pragma(text, { simple = false } = {}) {
    const rows = this.db.prepare('PRAGMA ' + text).all();
    return simple ? Object.values(rows[0] ?? {})[0] : rows;
  }
  transaction(work) {
    return (...args) => {
      const name = 'nested_' + this.depth++;
      this.db.exec('SAVEPOINT ' + name);
      try {
        const result = work(...args);
        this.db.exec('RELEASE ' + name);
        return result;
      } catch (error) {
        this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
        throw error;
      } finally { this.depth--; }
    };
  }
  loadExtension() { throw new Error('no extensions in tests'); }
  close() { this.db.close(); }
};
