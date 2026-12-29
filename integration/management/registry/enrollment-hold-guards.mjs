import { unavailable } from './enrollment-hold-audit.mjs'

// Reserved for the management database. Zero is legacy only without any hold objects.
const version = 1

export function beginHoldSchema(db) {
  if (!db.isTransaction) unavailable()
  const { user_version } = db.prepare('PRAGMA main.user_version').get()
  if (user_version === version) return false
  if (user_version !== 0 || db.prepare(`
    SELECT 1 FROM main.sqlite_schema WHERE lower(name) GLOB 'enrollment_hold_*'
  `).get()) unavailable()
  db.exec(`PRAGMA main.user_version = ${version}`)
  return true
}

// Persist in main so older processes opening the same file also observe a pause.
// SQL checks the durable head. The registry additionally replays the full ledger.
const allowed = `EXISTS (
  SELECT 1 FROM enrollment_hold_state AS state
  WHERE singleton = 1 AND paused = 0 AND sequence % 2 = 0
    AND sequence = (SELECT coalesce(max(sequence), 0) FROM enrollment_hold_audit)
    AND (SELECT user_version FROM pragma_user_version) = ${version}
    AND EXISTS (SELECT 1 FROM sqlite_schema WHERE name = 'enrollment_hold_marker'
      AND type = 'index' AND tbl_name = 'organization')
)`

const approval = 'NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL'
const guards = []
function guard(table, operation, condition = '1', timing = 'BEFORE') {
  const name = `enrollment_hold_${table}_${operation.toLowerCase()}`
  const sql = `CREATE TRIGGER ${name} ${timing} ${operation} ON ${table}
    WHEN (${condition}) AND NOT ${allowed}
    BEGIN SELECT RAISE(ABORT, 'enrollment-paused'); END`
  guards.push({ name, table, sql, operation, condition, timing })
}

guard('enrollment_review', 'INSERT', approval)
guard('enrollment_review', 'UPDATE', approval)
guard('enrollment_review_audit', 'INSERT', "NEW.action = 'approve'")
guard('enrollment_review_audit', 'UPDATE', "NEW.action = 'approve'")
guard('installation', 'INSERT')
guard('installation', 'UPDATE', `
  NEW.rowid IS NOT OLD.rowid OR NEW.id IS NOT OLD.id OR
  NEW.generation IS NOT OLD.generation OR
  NEW.fingerprint IS NOT OLD.fingerprint OR NEW.active > OLD.active`)
guard('installation', 'DELETE', 'OLD.active = 1')
// An unchanged restart attempts an UPSERT. Only a real insert (including REPLACE)
// reaches AFTER INSERT. Retirement deactivates the installation before deletion.
guard('assignment', 'INSERT', '1', 'AFTER')
guard('assignment', 'UPDATE', `
  NEW.rowid IS NOT OLD.rowid OR NEW.id IS NOT OLD.id OR
  NEW.site IS NOT OLD.site OR
  NEW.generation IS NOT OLD.generation OR NEW.binding IS NOT OLD.binding`)
guard('assignment', 'DELETE', 'EXISTS (SELECT 1 FROM installation WHERE id = OLD.id AND active = 1)')

export const bindingGuards = guards.filter(({ table }) => table === 'installation' || table === 'assignment')

export function installHoldGuards(db, legacy) {
  if (!db.isTransaction) unavailable()
  for (const { table, sql } of guards) {
    if (legacy || table === 'assignment') db.exec(sql)
  }
}

export function checkHoldGuards(db, rebuildingAssignment) {
  if (db.prepare('PRAGMA main.user_version').get().user_version !== version) unavailable()
  const saved = new Map(db.prepare(`
    SELECT name, sql FROM main.sqlite_schema
    WHERE type = 'trigger' AND name GLOB 'enrollment_hold_*'
  `).all().map(row => [row.name, row.sql]))
  for (const { name, table, sql } of guards) {
    if (rebuildingAssignment && table === 'assignment') continue
    if (saved.get(name) !== sql) unavailable()
  }
}
