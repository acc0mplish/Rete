import { realpathSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { validateDeviceAuditRecord } from './device-audit-record.mjs'
import { createDeliveryProof } from './policy-delivery-proof.mjs'
import { createDeliveryStore } from './policy-delivery-store.mjs'
import { createPolicyReceipts, policyTransaction } from './policy-receipts.mjs'
import { isDigest, positive, stale } from './policy-review.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const fields = ['organizationId', 'siteId', 'id', 'generation', 'version', 'digest',
  'issuer', 'first', 'records']
const invalid = () => fail(400, 'invalid-policy-audit')
const mismatch = () => fail(409, 'policy-audit-mismatch')

function normalize(input) {
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input)) ||
      Reflect.ownKeys(input).length !== fields.length ||
      !fields.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(input, key) ?? {}, 'value'))) invalid()
  const { organizationId, siteId, id, generation, version, digest, issuer, first, records } = input
  if (![organizationId, id].every(isDeviceId) || !isSiteId(siteId) ||
      ![generation, version, first].every(positive) || !isDigest(digest) || !isDigest(issuer) ||
      !Array.isArray(records) || records.length < 1 || records.length > 32) invalid()
  const normalized = []
  for (let index = 0; index < records.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(records, index)
    if (!entry || !Object.hasOwn(entry, 'value')) invalid()
    const valid = validateDeviceAuditRecord(entry.value)
    normalized.push({ ...valid, summary: valid.summary === null ? null : [valid.summary[0], valid.summary[1]] })
  }
  return { organizationId, siteId, id, generation, version, digest, issuer, first, records: normalized }
}

function checkOutcome(records, decision, module, acknowledgedAt, at) {
  if (decision !== 'allow' && decision !== 'deny') mismatch()
  for (const record of records) {
    // Audit timestamps have whole-second precision and policy times are milliseconds.
    if (record.timestamp <= Math.floor(acknowledgedAt / 1000) ||
        record.timestamp > Math.floor(at / 1000)) mismatch()
    const matches = decision === 'allow'
      ? record.event === 3 && record.module === 'policy.org' && record.reason === 255
      : record.event === 2 && record.module === module && record.reason === 4
    if (!matches || record.summary !== null) mismatch()
  }
}

const writers = new WeakMap()

function fileIdentity(path) {
  try {
    const canonical = realpathSync(path)
    const info = statSync(canonical, { bigint: true })
    if (info.isFile() && info.nlink === 1n) return [canonical, info.dev, info.ino]
  } catch {
    // General device audit still works on registries without a stable file identity.
  }
  return null
}

function sameFile(left, right) {
  return left !== null && right !== null && left.every((value, index) => value === right[index])
}

export function bindPolicyAuditWrite(registry, { db, deviceAudits, organization, requireReportBinding, write }) {
  if (writers.has(registry)) mismatch()
  const location = db.location()
  const identity = deviceAudits ? fileIdentity(location) : null

  function append(fingerprint, body, verify) {
    if (!deviceAudits) fail(404, 'not-found')
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 4 ||
        !['id', 'generation', 'first', 'records'].every(field => Object.hasOwn(body, field)) ||
        !isDeviceId(body.id) || !positive(body.generation) || !positive(body.first) ||
        !Array.isArray(body.records) || body.records.length < 1 || body.records.length > 32) {
      fail(400, 'invalid-audit')
    }
    return write(() => {
      verify?.()
      const saved = requireReportBinding(fingerprint, body)
      if (saved.report_suspended) fail(403, 'forbidden')
      return deviceAudits.collect({ organization: organization.id, id: body.id, generation: body.generation }, body)
    })
  }

  registry.deviceAudit = (fingerprint, body) => append(fingerprint, body)
  const access = { me: registry.me.bind(registry), detail: registry.detail.bind(registry) }
  writers.set(registry, { location, identity, organizationId: organization.id, append, access })
  return registry
}

export function createPolicyAuditIntake({
  path, registry, organizationId, resolveGrant, requesterRef, reviewerRef, clock = Date.now,
}) {
  const writer = writers.get(registry)
  const identity = fileIdentity(path)
  if (!writer || writer.organizationId !== organizationId || !sameFile(writer.identity, identity)) mismatch()
  const db = new DatabaseSync(writer.location)
  function verifyIdentity() {
    if (!sameFile(identity, fileIdentity(writer.location)) ||
        !sameFile(identity, fileIdentity(path)) ||
        db.location() !== writer.location) mismatch()
  }

  try {
    verifyIdentity()
    const receipts = createPolicyReceipts(db)
    const delivery = createDeliveryStore(db)
    const prove = createDeliveryProof({ db, registry: writer.access, organizationId, resolveGrant, clock })
    const dataVersion = db.prepare('PRAGMA main.data_version')
    const readVersion = () => dataVersion.get().data_version

    return {
      close: () => db.close(),
      collect(fingerprint, input) {
        const batch = normalize(input)
        const { id, generation, version, digest, first, records } = batch
        if (batch.organizationId !== organizationId) mismatch()
        verifyIdentity()
        const proofVersion = policyTransaction(db, () => {
          const observed = readVersion()
          const snapshot = receipts.snapshot(version)
          if (!snapshot || snapshot.digest !== digest || snapshot.manifest.requester !== batch.issuer) mismatch()
          if (version !== receipts.latest()) stale()
          const key = [organizationId, id]
          const saved = delivery.acceptance(...key)
          const receipt = delivery.acknowledgement(...key, version)
          if (saved?.generation !== generation || saved.version !== version || saved.digest !== digest ||
              receipt?.generation !== generation || receipt.digest !== digest ||
              !positive(saved.acceptedAt) || !positive(receipt.acknowledgedAt) ||
              saved.acceptedAt < snapshot.audit.at || receipt.acknowledgedAt < saved.acceptedAt) mismatch()
          const { target, at } = prove(snapshot, requesterRef, reviewerRef, id, generation, version, saved)
          if (target.siteId !== batch.siteId || receipt.acknowledgedAt > at) mismatch()
          checkOutcome(records, target.proposed, snapshot.manifest.draft.module, receipt.acknowledgedAt, at)
          return observed
        })
        const { accepted, duplicate } = writer.append(fingerprint, { id, generation, first, records }, () => {
          verifyIdentity()
          // Compare on the same proof connection after the registry owns the writer lock.
          // The proof transaction is read-only and has ended, so this sees intervening commits.
          if (db.isTransaction || readVersion() !== proofVersion) stale()
        })
        return { accepted, duplicate }
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
