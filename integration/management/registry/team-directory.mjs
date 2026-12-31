import { createHash } from 'node:crypto'
import { fail, isDeviceId } from './validation.mjs'

const RECOVERY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const TOMBSTONE_TABLE = 'team_directory_tombstone'
const AUDIT_TABLE = 'team_directory_audit'
const VERSION_DOMAIN = 'rete-team-directory-v1'
const VERSION_PATTERN = /^[0-9a-f]{64}$/

const enabled = () => process.env.RETE_TEAM_DIRECTORY === '1'
const stale = () => fail(409, 'stale-team-directory')

const schema = `
  CREATE TABLE IF NOT EXISTS ${TOMBSTONE_TABLE} (
    organization_id TEXT NOT NULL,
    binding TEXT NOT NULL,
    id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
    deleted_at INTEGER,
    recover_until INTEGER,
    seq INTEGER NOT NULL CHECK (seq >= 0),
    PRIMARY KEY (organization_id, binding)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ${AUDIT_TABLE} (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    organization_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    site_id TEXT NOT NULL,
    binding TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('delete', 'restore')),
    at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS team_directory_audit_org ON ${AUDIT_TABLE} (organization_id, at);
`

export function reconcileTeamDirectory(db) {
  if (!enabled()) return false
  db.exec(schema)
  return true
}

function validateCommand(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body))) fail(400, 'invalid-query')
  const keys = ['action', 'id', 'version']
  if (Reflect.ownKeys(body).length !== keys.length || !keys.every(key => Object.hasOwn(body, key)) ||
      !['delete', 'restore'].includes(body.action) || !isDeviceId(body.id) ||
      typeof body.version !== 'string' || !VERSION_PATTERN.test(body.version)) {
    fail(400, 'invalid-query')
  }
}

export function isDirectoryDeleted(db, saved) {
  if (!enabled() || !db || !saved || typeof saved !== 'object') return false
  if (typeof saved.binding !== 'string' || saved.binding === '' || typeof saved.id !== 'string') return false
  const site = saved.site ?? saved.site_id
  const installed = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(TOMBSTONE_TABLE)
  if (!installed) return false
  const row = db.prepare(`
    SELECT id, site_id, generation, deleted FROM ${TOMBSTONE_TABLE} WHERE binding = ?
  `).get(saved.binding)
  if (!row || row.deleted !== 1) return false
  return row.id === saved.id &&
    (site === undefined || row.site_id === site) &&
    (saved.generation === undefined || row.generation === saved.generation)
}

export function createTeamDirectory({
  db, scope, transact, organizationId, readScopedDevices, checkActiveBinding,
}) {
  if (typeof organizationId !== 'string' || organizationId === '') {
    throw new TypeError('organizationId is required')
  }

  const tableExists = name => Boolean(db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name))
  const tempGrantsInstalled = () => Boolean(db.prepare(
    "SELECT 1 AS present FROM sqlite_temp_master WHERE type = 'table' AND name = 'team_book_grant'",
  ).get())

  const versionFor = (saved, access, seq) => createHash('sha256').update(JSON.stringify([
    VERSION_DOMAIN, organizationId, saved.id, saved.site, saved.generation, saved.binding,
    String(access.revision), seq,
  ])).digest('hex')

  function loadStates() {
    if (!tableExists(TOMBSTONE_TABLE)) return new Map()
    const rows = db.prepare(`
      SELECT binding, id, site_id, generation, deleted, recover_until, seq
      FROM ${TOMBSTONE_TABLE} WHERE organization_id = ?
    `).all(organizationId)
    return new Map(rows.map(row => [row.binding, row]))
  }

  function loadAudit(access) {
    if (!tableExists(AUDIT_TABLE)) return []
    return db.prepare(`
      SELECT entry_id AS id, action, at, site_id
      FROM ${AUDIT_TABLE} WHERE organization_id = ?
      ORDER BY at ASC, audit_id ASC
    `).all(organizationId)
      .filter(row => access.allowed.has(row.site_id))
      .map(({ id, action, at }) => ({ id, action, at }))
  }

  function buildItems(devices, access, now, states) {
    const items = []
    for (const saved of devices) {
      const state = states.get(saved.binding)
      const matches = state && state.id === saved.id && state.site_id === saved.site &&
        state.generation === saved.generation
      if (matches && state.deleted === 1) {
        // An expired tombstone is permanently deleted: never return it and
        // never let it resurface as an active entry.
        if (now >= state.recover_until) continue
        items.push({
          id: saved.id, site: saved.site, generation: saved.generation,
          version: versionFor(saved, access, state.seq),
          deleted: true, recoverUntil: state.recover_until,
        })
      } else {
        items.push({
          id: saved.id, site: saved.site, generation: saved.generation,
          version: versionFor(saved, access, state?.seq ?? 0),
          deleted: false, recoverUntil: null,
        })
      }
    }
    items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    return items
  }

  function appendAudit(saved, action, at) {
    db.prepare(`
      INSERT INTO ${AUDIT_TABLE} (organization_id, entry_id, site_id, binding, action, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(organizationId, saved.id, saved.site, saved.binding, action, at)
  }

  function writeState(saved, deleted, now, recoverUntil, seq) {
    db.prepare(`
      INSERT INTO ${TOMBSTONE_TABLE} (organization_id, binding, id, site_id, generation,
        deleted, deleted_at, recover_until, seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (organization_id, binding) DO UPDATE SET
        id = excluded.id, site_id = excluded.site_id, generation = excluded.generation,
        deleted = excluded.deleted, deleted_at = excluded.deleted_at,
        recover_until = excluded.recover_until, seq = excluded.seq
    `).run(organizationId, saved.binding, saved.id, saved.site, saved.generation,
      deleted ? 1 : 0, deleted ? now : null, deleted ? recoverUntil : null, seq)
  }

  function teamDirectory(member, body) {
    if (!enabled()) fail(404, 'not-found')
    const access = scope(member)
    if (!access || !access.admin) fail(403, 'forbidden')
    if (typeof access.revision !== 'string' || access.revision === '') {
      fail(428, 'scope-revision-required')
    }
    if (body !== undefined) validateCommand(body)
    return transact(() => {
      const now = Date.now()
      const devices = readScopedDevices(access.allowed)
      if (body !== undefined) {
        if (!tableExists(TOMBSTONE_TABLE)) db.exec(schema)
        const { action, id, version } = body
        const saved = devices.find(device => device.id === id)
        if (!saved) fail(404, 'not-found')
        if (typeof saved.binding !== 'string' || saved.binding === '') {
          throw new Error('team directory binding missing')
        }
        const stillBound = checkActiveBinding.length >= 2
          ? checkActiveBinding(saved.id, saved.binding)
          : checkActiveBinding(saved)
        if (!stillBound) stale()
        const state = db.prepare(`
          SELECT id, site_id, generation, deleted, recover_until, seq
          FROM ${TOMBSTONE_TABLE} WHERE organization_id = ? AND binding = ?
        `).get(organizationId, saved.binding)
        const matches = state && state.id === saved.id && state.site_id === saved.site &&
          state.generation === saved.generation
        const deletedState = matches && state.deleted === 1 ? state : null
        if (deletedState && now >= deletedState.recover_until) stale()
        if (action === 'delete') {
          if (deletedState) stale()
          const seq = state?.seq ?? 0
          if (version !== versionFor(saved, access, seq)) stale()
          const recoverUntil = now + RECOVERY_WINDOW_MS
          writeState(saved, true, now, recoverUntil, seq + 1)
          // Revoke every temporary share for the exact current binding.
          if (tempGrantsInstalled()) {
            db.prepare('DELETE FROM temp.team_book_grant WHERE binding = ?').run(saved.binding)
          }
          appendAudit(saved, 'delete', now)
        } else {
          if (!deletedState || version !== versionFor(saved, access, deletedState.seq)) stale()
          // Restoring the directory entry never restores revoked shares.
          writeState(saved, false, now, null, deletedState.seq + 1)
          appendAudit(saved, 'restore', now)
        }
      }
      const states = loadStates()
      return {
        items: buildItems(devices, access, now, states),
        audit: loadAudit(access),
      }
    })
  }

  return teamDirectory
}
