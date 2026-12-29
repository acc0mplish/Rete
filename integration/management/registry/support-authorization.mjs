import { createHash } from 'node:crypto'
import { createActiveBindingGuard } from './binding-integrity.mjs'
import { prepareSupportHistory } from './support-history.mjs'
import { fail, isDeviceId } from './validation.mjs'

export const digest = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
export const stale = () => fail(409, 'stale-support')
export const forbidden = () => fail(403, 'forbidden')
export const identity = actor => {
  if (!isDeviceId(actor?.id) || ![actor.issuer, actor.subject].every(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\p{Cc}\p{Cs}]/u.test(value))) forbidden()
  return digest(actor.id, actor.issuer, actor.subject)
}

export function createSupportAuthorization({ db, registry, organizationId, verifyContext, resolveTarget }) {
  const checkBinding = createActiveBindingGuard(db, organizationId)
  const history = prepareSupportHistory(db)
  const active = db.prepare(`
    SELECT a.binding, i.fingerprint FROM assignment a JOIN installation i USING (id, generation)
    WHERE a.site = ? AND a.id = ? AND a.generation = ? AND i.active = 1
  `)
  const row = db.prepare('SELECT * FROM support_queue WHERE binding = ?')
  const claim = db.prepare(`
    SELECT revision, actor_hash FROM support_receipt
    WHERE binding = ? AND action = 'claim' ORDER BY revision DESC LIMIT 1
  `)
  const blocked = db.prepare('SELECT 1 FROM support_offboarded WHERE site = ? AND actor = ?')

  function context(principal, role) {
    const current = verifyContext(principal)
    if (current?.synthetic !== true || current.organizationId !== organizationId ||
        current.role !== role || typeof current.revision !== 'string' || !current.revision) forbidden()
    identity(current.actor)
    return current
  }

  function target(saved) {
    const resolved = resolveTarget({
      organizationId, binding: saved.binding,
      site: saved.site, deviceId: saved.device_id, generation: saved.generation,
    })
    const { host, user, operations, expiresAt, transport = 'direct' } = resolved ?? {}
    if (!Array.isArray(operations) || !operations.every(isDeviceId) ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || !['direct', 'relay'].includes(transport)) forbidden()
    const hostIdentity = identity(host)
    const userIdentity = identity(user)
    if (host.issuer === user.issuer && host.subject === user.subject) forbidden()
    return {
      host: hostIdentity, user: userIdentity, hostId: host.id, userId: user.id,
      operations: [...new Set(operations)].sort(), expiresAt, transport,
    }
  }

  function live(pin, principal, role, stopping = false) {
    const saved = row.get(pin.binding)
    history.verify(pin.site)
    const latest = claim.get(pin.binding)
    if (!saved || saved.device_id !== pin.deviceId || saved.site !== pin.site ||
        saved.generation !== pin.generation || latest?.revision !== pin.claim ||
        latest.actor_hash !== pin.ownerHash) stale()
    const current = context(principal, role)
    if (role !== 'operator' && (current.binding !== pin.binding || current.site !== pin.site)) forbidden()
    if (identity(current.actor) !== pin[role]) forbidden()
    history.project(saved, { actor: pin.ownerHash, role: 'operator' }, false)
    if (stopping) {
      if (!saved.revoked || saved.owner !== null || saved.host_stop) stale()
      return
    }

    const installation = active.get(pin.site, pin.deviceId, pin.generation)
    if (installation?.binding !== pin.binding || saved.owner !== pin.ownerHash ||
        saved.controller_ack !== 1 || saved.host_ack !== 1 || saved.revoked ||
        blocked.get(pin.site, pin.ownerHash)) stale()
    checkBinding(installation)
    if (JSON.stringify(target(saved)) !== JSON.stringify(pin.target)) stale()
    if (role === 'operator') {
      const access = registry.me(current.actor)
      if (access.organization.id !== organizationId || access.scopeRevision !== current.scopeRevision ||
          !access.scope.sites.some(site => site.id === pin.site)) forbidden()
    }
  }

  return { active, row, claim, target, live }
}

// #82 owns its transaction and clock commit hooks. Run the live gate after
// BEGIN IMMEDIATE on the same connection, including during session initialization.
export function guardedEvidenceDatabase(db, guard) {
  let capture, dispose
  return {
    withTimeline(install, operation) {
      capture = install
      try {
        return operation()
      } finally {
        capture = dispose = undefined
      }
    },
    get isTransaction() { return db.isTransaction },
    prepare: sql => db.prepare(sql),
    exec(sql) {
      if (sql === 'COMMIT') dispose?.()
      db.exec(sql)
      if (sql === 'BEGIN IMMEDIATE') {
        try {
          guard()
          dispose = capture?.()
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      }
    },
  }
}
