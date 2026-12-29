import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { kinship, normalize, words } from './conversation.js'

// Hosts provide a high-entropy, opaque profile. Neither the token nor chat logs go on disk.
export function namespace(avatar, profile) {
  if (!/^[0-9a-f]{64}$/.test(profile)) throw new Error('Invalid profile')
  return createHash('sha256')
    .update(JSON.stringify([avatar, profile]))
    .digest('hex')
}

export class Memory {
  constructor(path = ':memory:') {
    this.persistent = path !== ':memory:'
    this.db = new DatabaseSync(path)
    if (this.persistent) {
      // Existing caller notebooks are the only accepted unmarked SQLite files.
      try {
        const { application_id: app } = this.db.prepare('PRAGMA application_id').get()
        const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()
        const cols = this.db.prepare('PRAGMA table_info(notes)').all().map(c => c.name).join(',')
        if ((app && app !== 0x4c495445) || tables.some(t => t.name !== 'notes')
          || (tables.length && cols !== 'id,scope,key,fact,saved_at,source')) throw Error('Invalid caller notebook')
        chmodSync(path, 0o600)
        if (!app) this.db.exec('PRAGMA application_id=0x4c495445')
      } catch (err) { this.db.close(); throw err }
    }
    this.db.exec(
      'PRAGMA secure_delete = ON; PRAGMA busy_timeout = 1000;' +
        'CREATE TABLE IF NOT EXISTS notes (' +
        'id INTEGER PRIMARY KEY, scope TEXT NOT NULL, key TEXT NOT NULL, fact TEXT NOT NULL, ' +
        "saved_at TEXT DEFAULT CURRENT_TIMESTAMP, source TEXT DEFAULT 'explicit-user', UNIQUE(scope,key))",
    )
  }
  close() {
    this.db.close()
  }
  list(scope) {
    return this.db
      .prepare('SELECT fact,saved_at,source FROM notes WHERE scope=? ORDER BY id DESC')
      .all(scope)
  }
  // A handful, the ones closest to what is said first, then the newest.
  recall(scope, said) {
    const facts = this.list(scope).map(({ fact }) => fact), scores = kinship(said, facts.map(words))
    return facts.map((fact, i) => [fact, scores[i]]).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([fact]) => fact)
  }
  apply(scope, { op, fact }) {
    if (op === 'clear') return this.db.prepare('DELETE FROM notes WHERE scope=?').run(scope).changes
    if (op === 'forget')
      return this.db.prepare('DELETE FROM notes WHERE scope=? AND fact=?').run(scope, fact).changes
    if (op !== 'remember') throw new Error('Unsupported operation')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db
        .prepare('INSERT OR REPLACE INTO notes(scope,key,fact) VALUES(?,?,?)')
        .run(scope, normalize(fact), fact)
      this.db
        .prepare(
          'DELETE FROM notes WHERE scope=? AND id NOT IN (SELECT id FROM notes WHERE scope=? ORDER BY id DESC LIMIT 64)',
        )
        .run(scope, scope)
      this.db.exec('COMMIT')
      return 1
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
}
