import { createAddressBookRetention } from './address-book-retention.mjs'
import { createAddressBookPermissions } from './address-book-permissions.mjs'

// A dedicated synthetic store. The caller owns the connection and supplies live authority.
export function createAddressBookAccess({ db, initial, now, memberTeams, readMoveDestination, ...context }) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS address_book_snapshot (
      organization_id TEXT PRIMARY KEY, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS address_book_audit (
      sequence INTEGER PRIMARY KEY, organization_id TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS address_book_operation (
      organization_id TEXT NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL,
      body TEXT NOT NULL, PRIMARY KEY (organization_id, actor, id)
    );
  `)
  const { organizationId } = context
  if (initial) {
    db.prepare('INSERT OR IGNORE INTO address_book_snapshot VALUES (?, ?)').run(organizationId,
      JSON.stringify({ organizationId, authorityEpoch: initial.authorityEpoch,
        devices: initial.devices, grants: initial.grants, revoked: [...initial.revoked] }))
  }
  const load = db.prepare('SELECT body FROM address_book_snapshot WHERE organization_id = ?')
  const save = db.prepare('UPDATE address_book_snapshot SET body = ? WHERE organization_id = ?')
  const history = db.prepare('SELECT body FROM address_book_audit WHERE organization_id = ? ORDER BY sequence')
  const append = db.prepare('INSERT INTO address_book_audit (organization_id, body) VALUES (?, ?)')
  const lookup = db.prepare('SELECT body FROM address_book_operation WHERE organization_id = ? AND actor = ? AND id = ?')
  const record = db.prepare('INSERT INTO address_book_operation VALUES (?, ?, ?, ?)')

  function transact(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const before = load.get(organizationId)?.body
      if (!before) throw new Error('missing address book snapshot')
      const snapshot = JSON.parse(before)
      snapshot.now = now()
      snapshot.memberTeams = memberTeams()
      snapshot.revoked = new Set(snapshot.revoked)
      const events = history.all(organizationId).map(({ body }) => JSON.parse(body))
      const count = events.length
      const result = operation(snapshot, events, {
        get(actor, id) {
          const saved = lookup.get(organizationId, actor, id)
          return saved && JSON.parse(saved.body)
        },
        put(actor, id, receipt) {
          record.run(organizationId, actor, id, JSON.stringify(receipt))
        },
      })
      const { now: time, memberTeams: teams, revoked, ...state } = snapshot
      const after = JSON.stringify({ ...state, revoked: [...revoked] })
      if (after !== before) save.run(after, organizationId)
      for (const event of events.slice(count)) append.run(organizationId, JSON.stringify(event))
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return {
    retention: createAddressBookRetention({ ...context, transact, readMoveDestination }),
    change: createAddressBookPermissions(context, transact),
    transact,
  }
}
