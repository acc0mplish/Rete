import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { createAuditOperator } from '../audit-operator.mjs'
import { resolveAuditLimit } from './audit-limit.mjs'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

const previews = new Map()
const maxPreviews = 256
const ttl = 300_000

export function createOperatorAccess(options) {
  const { db, organizationId, scope, findBound, inScope, checkActiveBinding, assignments, auditLimit } = options
  const limited = 'auditLimit' in options
  const instance = Symbol()
  const operator = createAuditOperator({
    db,
    verifyContext({ member, login }, { id, generation }) {
      const { configured, admin, allowed, revision } = scope(member)
      if (!admin) return null
      const saved = findBound.get(id)
      if (!saved || saved.generation !== generation || !inScope(saved, allowed) ||
          !isOperationId(saved.binding) || saved.group_label === null) return null
      checkActiveBinding(saved)
      const { group, editVersion } = assignments.project(id, true)
      if (!group || group.label !== saved.group_label || group.siteId !== saved.site) return null
      const context = {
        actor: configured, organization: organizationId, site: saved.site, group: group.id,
        id, generation, binding: saved.binding, teamId: null,
        revision: login, permissionRevision: JSON.stringify([revision, editVersion]),
        canQuery: true, canExport: true,
      }
      return limited ? resolveAuditLimit(auditLimit, context, login) : context
    },
  })

  function owner(member, login) {
    const { configured, admin } = scope(member)
    if (!admin) fail(403, 'forbidden')
    if (typeof login !== 'string' || !/^[0-9a-f]{32}$/.test(login) || login.length !== 32) {
      fail(401, 'unauthenticated')
    }
    return JSON.stringify([organizationId, configured.id, configured.issuer, configured.subject, login])
  }

  return {
    preview(member, login, { id, generation, from, until }) {
      const key = owner(member, login)
      const issuedAt = performance.now()
      for (const [previewId, saved] of previews) {
        if (saved.expiresAt <= issuedAt) previews.delete(previewId)
      }
      if (previews.size >= maxPreviews) fail(503, 'unavailable')
      const snapshot = operator.query({ member, login }, { id, generation, from, until })
      let previewId = randomUUID()
      while (previews.has(previewId)) previewId = randomUUID()
      previews.set(previewId, { instance, key, snapshot, expiresAt: issuedAt + ttl })
      return { previewId, rows: snapshot.rows }
    },
    export(member, login, previewId) {
      const key = owner(member, login)
      const saved = previews.get(previewId)
      if (saved?.instance !== instance || saved.key !== key) fail(403, 'forbidden')
      previews.delete(previewId)
      if (saved.expiresAt <= performance.now()) fail(403, 'forbidden')
      const result = operator.export({ member, login }, saved.snapshot)
      if (result.status === 'denied') fail(403, 'forbidden')
      if (result.status !== 'exported') fail(503, 'unavailable')
      return JSON.parse(result.payload)
    },
    close() {
      for (const [previewId, saved] of previews) {
        if (saved.instance === instance) previews.delete(previewId)
      }
    },
  }
}
