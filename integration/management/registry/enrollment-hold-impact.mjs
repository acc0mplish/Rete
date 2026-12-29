import { createHash } from 'node:crypto'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

export const holdDigest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)
export const holdUnavailable = () => fail(503, 'unavailable')
export const holdJson = value => JSON.stringify(value)
const nonempty = value => typeof value === 'string' && value.length > 0
const positive = value => Number.isSafeInteger(value) && value > 0
const isTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value

function validProof(row) {
  if (!holdDigest(row.actor_hash) || !holdDigest(row.revision)) return false
  if (row.nonce === null) {
    return row.issued_at === null && row.expires_at === null && isTime(row.verified_at)
  }
  return holdDigest(row.nonce) && row.verified_at === null &&
    isTime(row.issued_at) && isTime(row.expires_at) &&
    Date.parse(row.expires_at) - Date.parse(row.issued_at) === 540_000
}

function validCode(row, organizationId) {
  const { issued_at: issued, expires_at: expires, consumed_at: consumed, digest } = row
  const verified = Date.parse(row.verified_at)
  return row.organization_id === organizationId && isDeviceId(row.id) && isSiteId(row.site_id) &&
    holdDigest(row.actor_hash) && holdDigest(row.revision) && holdDigest(row.spki_sha256) &&
    isTime(row.verified_at) && Number.isSafeInteger(issued) && Number.isSafeInteger(expires) &&
    issued >= verified && issued < verified + 600_000 && expires - issued === 600_000 &&
    [0, 1].includes(row.detached) &&
    (digest === null || (digest instanceof Uint8Array && digest.length === 32)) &&
    (consumed === null || (digest === null && Number.isSafeInteger(consumed) && consumed >= issued && consumed < expires))
}

export function readEnrollmentHoldImpact(db, organizationId, state) {
  const all = sql => db.prepare(sql).all()
  const organization = all('SELECT singleton, id FROM main.organization ORDER BY singleton')
  if (organization.length !== 1 || organization[0].singleton !== 1 || organization[0].id !== organizationId) {
    holdUnavailable()
  }

  const reviews = all(`SELECT id, site_id, name, spki_sha256, binding, approved_by, approved_at
    FROM main.enrollment_review ORDER BY id`)
  const reviewAudit = all(`SELECT CAST(ordinal AS TEXT) AS ordinal, organization_id, id, site_id,
    spki_sha256, action, actor, recorded_at FROM main.enrollment_review_audit ORDER BY enrollment_review_audit.ordinal`)
  const revocations = reviewAudit.filter(row => row.action === 'revoke')
  const revoked = new Set(revocations.map(row => row.spki_sha256))
  const candidates = new Map(reviews.map(row => [row.id, row]))
  if (revoked.size !== revocations.length || candidates.size !== reviews.length ||
      new Set(reviews.map(row => row.spki_sha256)).size !== reviews.length) holdUnavailable()
  for (const row of reviewAudit) {
    if (row.organization_id !== organizationId || !isDeviceId(row.id) || !isSiteId(row.site_id) ||
        !holdDigest(row.spki_sha256) || !['approve', 'revoke', 'invalidate'].includes(row.action) ||
        !nonempty(row.actor) || !isTime(row.recorded_at)) holdUnavailable()
  }
  for (const row of reviews) {
    if (!isDeviceId(row.id) || !isSiteId(row.site_id) || !nonempty(row.name) ||
        !holdDigest(row.spki_sha256) || !holdDigest(row.binding) ||
        (row.approved_by === null ? row.approved_at !== null :
          !nonempty(row.approved_by) || !isTime(row.approved_at) || revoked.has(row.spki_sha256))) {
      holdUnavailable()
    }
  }

  // Enrollment binding and liveness are persisted separately from polling observations.
  const installations = all('SELECT * FROM main.installation ORDER BY id')
  const assignments = all('SELECT * FROM main.assignment ORDER BY id')
  const usedCertificates = all('SELECT fingerprint FROM main.used_certificate ORDER BY fingerprint')
  const fingerprints = new Set(usedCertificates.map(row => row.fingerprint))
  const bound = new Map(installations.map(row => [row.id, row]))
  if (bound.size !== installations.length || fingerprints.size !== usedCertificates.length ||
      new Set(installations.map(row => row.fingerprint)).size !== installations.length ||
      new Set(assignments.map(row => row.id)).size !== assignments.length ||
      new Set(assignments.map(row => row.binding)).size !== assignments.length ||
      assignments.length !== installations.filter(row => row.active === 1).length ||
      usedCertificates.some(row => !holdDigest(row.fingerprint))) holdUnavailable()
  for (const row of installations) {
    if (!isDeviceId(row.id) || !positive(row.generation) || !fingerprints.has(row.fingerprint) ||
        ![0, 1].includes(row.active) || candidates.has(row.id)) holdUnavailable()
  }
  for (const row of assignments) {
    const installation = bound.get(row.id)
    if (installation?.active !== 1 || installation.generation !== row.generation ||
        !isSiteId(row.site) || !nonempty(row.binding)) holdUnavailable()
  }

  const proofs = all(`SELECT id, actor_hash, revision, nonce, issued_at, expires_at, verified_at
    FROM main.enrollment_proof ORDER BY id, actor_hash`)
  if (new Set(proofs.map(row => holdJson([row.id, row.actor_hash]))).size !== proofs.length ||
      proofs.some(row => !candidates.get(row.id)?.approved_by || !validProof(row))) holdUnavailable()
  const proofAudit = all('SELECT CAST(rowid AS TEXT) AS row_key, * FROM main.enrollment_proof_audit ORDER BY rowid')
  const codeTables = ['enrollment_code', 'enrollment_code_audit', 'enrollment_code_status_audit', 'enrollment_code_clock']
  const hasTable = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?")
  const hasCodes = Boolean(hasTable.get(codeTables[0]))
  if (codeTables.some(name => Boolean(hasTable.get(name)) !== hasCodes)) holdUnavailable()
  const codes = hasCodes ? all('SELECT CAST(rowid AS TEXT) AS row_key, * FROM main.enrollment_code ORDER BY rowid') : []
  if (codes.some(row => !validCode(row, organizationId))) holdUnavailable()
  const codeHistory = hasCodes ? codeTables.slice(1).map(table =>
    all(`SELECT CAST(rowid AS TEXT) AS row_key, * FROM main.${table} ORDER BY rowid`)) : []

  const approvals = reviews.filter(row => row.approved_by !== null)
  const unused = codes.filter(row => row.digest !== null)
  if (new Set(unused.map(row => row.id)).size !== unused.length) holdUnavailable()
  const counts = { approved: approvals.length, proofs: proofs.length, codes: unused.length }
  if (state.paused && Object.values(counts).some(count => count !== 0)) holdUnavailable()
  const installationBindings = installations.map(({ id, generation, fingerprint, active }) =>
    [id, generation, fingerprint, active])
  const assignmentBindings = assignments.map(({ id, generation, site, binding }) => [id, generation, site, binding])
  const relevantAudit = reviewAudit.filter(row => row.action === 'revoke' ||
    candidates.get(row.id)?.spki_sha256 === row.spki_sha256)
  const revision = createHash('sha256').update(holdJson([
    'rete-enrollment-hold-v1', organizationId, state.authority, state.sequence, state.paused, state.changedAt,
    reviews, relevantAudit, installationBindings, assignmentBindings, proofs, unused,
  ])).digest('hex')
  const rows = { reviews, reviewAudit, installations, assignments, usedCertificates, proofs, proofAudit, codes, codeHistory }
  return { revision, counts, approvals, rows, hasCodes }
}
