import { createHash } from 'node:crypto'
import { createActiveBindingGuard } from './binding-integrity.mjs'
import { previewPolicy } from './policy-preview.mjs'
import { isDeviceId, fail } from './validation.mjs'

export const policySource = 'synthetic-organization-policy'
export const policyApply = 'snapshot-only'
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const positive = value => Number.isSafeInteger(value) && value > 0
export const isDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const stale = () => fail(409, 'stale-policy-release')
const invalid = () => fail(400, 'invalid-policy-release')
const forbidden = () => fail(403, 'invalid-policy-proof')

function exact(value, keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value'))
}

export function releaseInput(value, now) {
  if (!exact(value, ['source', 'apply', 'version', 'notBefore', 'expiresAt', 'restoreFrom', 'draft']) ||
      value.source !== policySource || value.apply !== policyApply || !positive(value.version) ||
      !positive(value.notBefore) || !positive(value.expiresAt) || value.expiresAt <= now ||
      value.notBefore >= value.expiresAt ||
      (value.restoreFrom !== null && (!positive(value.restoreFrom) || value.restoreFrom >= value.version))) invalid()

  const { draft } = value
  if (!exact(draft, ['module', 'organization', 'group', 'device', 'targets']) ||
      !Array.isArray(draft.targets) || draft.targets.length < 1 || draft.targets.length > 100) invalid()
  const exception = entry => {
    if (entry === null) return null
    if (!exact(entry, ['id', 'action'])) invalid()
    return { id: entry.id, action: entry.action }
  }
  const targets = Array.from(draft.targets, target => {
    if (!exact(target, ['id', 'editVersion']) || !isDeviceId(target.id) || !isDigest(target.editVersion)) invalid()
    return { id: target.id, editVersion: target.editVersion }
  }).sort((left, right) => left.id < right.id ? -1 : Number(left.id !== right.id))
  return {
    source: value.source, apply: value.apply, version: value.version, notBefore: value.notBefore,
    expiresAt: value.expiresAt, restoreFrom: value.restoreFrom,
    draft: {
      module: draft.module, organization: draft.organization,
      group: exception(draft.group), device: exception(draft.device), targets,
    },
  }
}

export function checkWindow(manifest, now, publishing = false) {
  if (now < manifest.requestedAt || now >= manifest.expiresAt || (publishing && now < manifest.notBefore)) stale()
}

export function createPolicyReview({ db, registry, organizationId, resolveGrant }) {
  const checkActive = createActiveBindingGuard(db, organizationId)
  const installation = db.prepare(`
    SELECT generation, fingerprint FROM main.installation WHERE id = ? AND active = 1
  `)

  function prove(reference, now) {
    if (typeof reference !== 'string' || reference.length < 1 || reference.length > 512) forbidden()
    const grant = resolveGrant(reference)
    if (grant?.source !== policySource || grant.organizationId !== organizationId ||
        !positive(grant.issuedAt) || !positive(grant.expiresAt) ||
        grant.issuedAt > now || grant.expiresAt <= now ||
        typeof grant.revision !== 'string' || grant.revision.length < 1 || grant.revision.length > 512) forbidden()
    const { id, issuer, subject } = grant.member ?? {}
    if (!isDeviceId(id) || ![issuer, subject].every(value => typeof value === 'string' && value.length > 0)) forbidden()
    const member = { id, issuer, subject }
    const access = registry.me(member)
    if (access.organization.id !== organizationId || access.principal.id !== id ||
        access.principal.role !== 'admin' || access.permissions.organization !== true ||
        !isDigest(access.scopeRevision)) forbidden()

    const actor = digest([issuer, subject])
    return {
      member, actor, revision: access.scopeRevision, issuedAt: grant.issuedAt, expiresAt: grant.expiresAt,
      binding: digest([organizationId, actor, id, access.scopeRevision, reference,
        grant.revision, grant.issuedAt, grant.expiresAt]),
    }
  }

  function targets(proof, draft) {
    const sites = new Map()
    const page = previewPolicy({ admin: true, revision: proof.revision }, draft, ids => new Map(ids.map(id => {
      const detail = registry.detail(proof.member, id)
      const saved = installation.get(id)
      if (!saved || detail.scopeRevision !== proof.revision) stale()
      checkActive(saved)
      const { site, group, editVersion } = detail.device
      sites.set(id, site.id)
      return [id, { generation: saved.generation, groupId: group?.id ?? null, editVersion }]
    })))
    return page.items.map(({ id, generation, groupId, proposed }) => ({
      id, generation, siteId: sites.get(id), groupId, proposed,
    }))
  }

  return { prove, targets }
}

export function checkRestoration(manifest, restored) {
  if (manifest.restoreFrom === null) return
  const settings = ({ draft, targets }) => [draft.module, draft.organization, draft.group, draft.device, targets]
  if (!restored || digest(settings(manifest)) !== digest(settings(restored))) stale()
}
