import { digest, isDigest } from './policy-review.mjs'
import { fail } from './validation.mjs'

const unavailable = () => fail(503, 'policy-release-unavailable')

export function policyTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

export function createPolicyReceipts(db) {
  const tables = {
    policy_release_request: 'digest TEXT PRIMARY KEY, manifest TEXT NOT NULL, requester TEXT NOT NULL',
    policy_release_approval: 'digest TEXT PRIMARY KEY, reviewer TEXT NOT NULL, binding TEXT NOT NULL, at INTEGER NOT NULL',
    policy_release_snapshot: 'version INTEGER PRIMARY KEY, digest TEXT NOT NULL, manifest TEXT NOT NULL',
    policy_release_audit: 'version INTEGER PRIMARY KEY, digest TEXT NOT NULL, requester TEXT NOT NULL, reviewer TEXT NOT NULL, at INTEGER NOT NULL',
  }
  policyTransaction(db, () => {
    for (const [table, columns] of Object.entries(tables)) {
      db.exec(`CREATE TABLE IF NOT EXISTS main.${table} (${columns}) STRICT`)
      const key = table.endsWith('snapshot') || table.endsWith('audit') ? 'version' : 'digest'
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS main.${table}_insert BEFORE INSERT ON ${table}
        WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${key} = NEW.${key})
        BEGIN SELECT RAISE(ABORT, 'immutable policy release'); END;
        CREATE TRIGGER IF NOT EXISTS main.${table}_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'immutable policy release'); END;
        CREATE TRIGGER IF NOT EXISTS main.${table}_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'immutable policy release'); END;
      `)
    }
  })

  const request = db.prepare('SELECT * FROM main.policy_release_request WHERE digest = ?')
  const approval = db.prepare('SELECT * FROM main.policy_release_approval WHERE digest = ?')
  const snapshot = db.prepare('SELECT * FROM main.policy_release_snapshot WHERE version = ?')
  const head = db.prepare('SELECT max(version) AS version FROM main.policy_release_snapshot')
  const audit = db.prepare('SELECT * FROM main.policy_release_audit WHERE version = ?')
  const insertRequest = db.prepare('INSERT INTO main.policy_release_request VALUES (?, ?, ?)')
  const insertApproval = db.prepare('INSERT INTO main.policy_release_approval VALUES (?, ?, ?, ?)')
  const insertSnapshot = db.prepare('INSERT INTO main.policy_release_snapshot VALUES (?, ?, ?)')
  const insertAudit = db.prepare('INSERT INTO main.policy_release_audit VALUES (?, ?, ?, ?, ?)')
  const total = db.prepare('SELECT total_changes() AS count')

  function write(statement, ...args) {
    if (!db.isTransaction) unavailable()
    const before = total.get().count
    if (statement.run(...args).changes !== 1 || total.get().count !== before + 1) unavailable()
  }

  function manifest(row) {
    const parsed = JSON.parse(row.manifest)
    if (!isDigest(row.digest) || digest(parsed) !== row.digest) unavailable()
    return parsed
  }

  function readSnapshot(version) {
    const row = snapshot.get(version)
    if (!row) return null
    const saved = manifest(row)
    const event = audit.get(version)
    if (saved.version !== version || event?.digest !== row.digest || event.requester !== saved.requester ||
        !isDigest(event.reviewer) || event.reviewer === event.requester) unavailable()
    return { digest: row.digest, manifest: saved, audit: { ...event } }
  }

  return {
    latest: () => head.get().version ?? 0,
    request(key) {
      const row = request.get(key)
      return row ? { manifest: manifest(row), binding: row.requester } : null
    },
    approval: key => approval.get(key),
    snapshot: readSnapshot,
    saveRequest: (key, value, binding) => write(insertRequest, key, JSON.stringify(value), binding),
    saveApproval: (key, proof, at) => write(insertApproval, key, proof.actor, proof.binding, at),
    publish(key, value, reviewer, at) {
      write(insertSnapshot, value.version, key, JSON.stringify(value))
      write(insertAudit, value.version, key, value.requester, reviewer, at)
      return readSnapshot(value.version)
    },
  }
}
