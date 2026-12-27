import { createHash } from 'node:crypto'
import { normalizeAssignmentLabel } from './assignments.mjs'
import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const permissions = new Map([
  ['inventory:read', 'inventory'],
  ['policy-evidence:read', 'policy'],
  ['report-watches:read', 'watches'],
])
const invalid = () => fail(400, 'invalid-assignment')

function hasFields(value, first, second) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === 2 && Object.hasOwn(value, first) && Object.hasOwn(value, second)
}

function parse(body) {
  if (!hasFields(body, 'targets', 'group') || !Array.isArray(body.targets) ||
      body.targets.length < 1 || body.targets.length > 100) invalid()
  const group = normalizeAssignmentLabel(body.group)
  const ids = new Set()
  for (const target of body.targets) {
    if (!hasFields(target, 'id', 'editVersion') || !isDeviceId(target.id) || ids.has(target.id) ||
        typeof target.editVersion !== 'string' || !/^[0-9a-f]{64}$/.test(target.editVersion)) invalid()
    ids.add(target.id)
  }
  return { group, targets: body.targets }
}

export function createGroupImpact({
  db, readers = [], organizationId, transact, scope, devices, findActive, findBound, assignments,
}) {
  const serviceReaders = readers.map(({ organizationId, siteId, groupId, permission, expiresAt }) =>
    ({ organizationId, siteId, groupId, permission, expiresAt }))
  db.exec(`
    CREATE TABLE IF NOT EXISTS group_impact_audit (
      actor_hash TEXT NOT NULL,
      site_id TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      target_count INTEGER NOT NULL CHECK (target_count BETWEEN 1 AND 100),
      changed_count INTEGER NOT NULL CHECK (changed_count BETWEEN 0 AND target_count)
    ) STRICT;
  `)
  const audit = db.prepare(`
    INSERT INTO group_impact_audit (actor_hash, site_id, recorded_at, target_count, changed_count)
    VALUES (?, ?, ?, ?, ?)
  `)

  function counts(siteId, group, asOf) {
    const result = { inventory: 0, policy: 0, watches: 0 }
    if (group === null) return result
    const groupId = createHash('sha256').update(JSON.stringify([siteId, group])).digest('hex')
    let total = 0
    for (const reader of serviceReaders) {
      if (reader.organizationId !== organizationId || reader.siteId !== siteId || reader.groupId !== groupId) continue
      const field = permissions.get(reader.permission)
      const expiry = Date.parse(reader.expiresAt)
      if (!field || !Number.isFinite(expiry) || new Date(expiry).toISOString() !== reader.expiresAt ||
          reader.expiresAt <= asOf) continue
      if (++total > 32) fail(503, 'unavailable')
      result[field]++
    }
    return result
  }

  return (member, body) => transact(() => {
    const { configured, admin, allowed, revision } = scope(member)
    if (!admin) fail(403, 'forbidden')
    const { group, targets } = parse(body)
    let siteId
    const current = targets.map(({ id, editVersion }) => {
      const device = devices.get(id)
      const active = device && allowed.has(device.site) && findActive.get(id)
      if (!active || active.generation !== device.generation || active.fingerprint !== device.fingerprint) {
        fail(404, 'not-found')
      }
      if (siteId !== undefined && siteId !== device.site) invalid()
      siteId = device.site
      const saved = findBound.get(id)
      if (!saved || saved.site !== siteId || assignments.project(id, true).editVersion !== editVersion) {
        fail(409, 'stale-assignment')
      }
      return saved.group_label
    })
    const asOf = new Date().toISOString()
    const after = counts(siteId, group, asOf)
    let changedCount = 0
    const items = targets.map(({ id, editVersion }, index) => {
      const changed = current[index] !== group
      if (changed) changedCount++
      const before = changed ? counts(siteId, current[index], asOf) : after
      return { id, editVersion, before, changed }
    })
    if (audit.run(actorHash(configured), siteId, asOf, targets.length, changedCount).changes !== 1) {
      fail(503, 'unavailable')
    }
    return { scopeRevision: revision, asOf, siteId, group, after, items }
  })
}
