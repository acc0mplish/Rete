import { isDeepStrictEqual } from 'node:util'
import { createActiveBindingGuard } from './registry/binding-integrity.mjs'
import { isOperationId } from './registry/receipts.mjs'
import { parseTrustCheckpoint } from './registry/trust-rollout-config.mjs'
import { timestamp, unavailable } from './registry/trust-rollout-store.mjs'
import { isDeviceId } from './registry/validation.mjs'

const positive = value => Number.isSafeInteger(value) && value > 0

export function readRotationPrior(db, checkpoint) {
  const row = db.prepare(`
    SELECT previous_key_id, target_key_id, retired_key_ids FROM trust_evidence WHERE revision = ?
  `).get(checkpoint.revision - 1)
  const prior = row && parseTrustCheckpoint({
    organizationId: checkpoint.organizationId, revision: checkpoint.revision - 1,
    previousKeyId: row.previous_key_id, targetKeyId: row.target_key_id,
    retiredKeyIds: JSON.parse(row.retired_key_ids),
  })
  if (!prior || prior.targetKeyId !== checkpoint.previousKeyId ||
      checkpoint.retired.size !== prior.retired.size + 1 ||
      !checkpoint.retired.has(prior.previousKeyId) ||
      [...prior.retired].some(key => !checkpoint.retired.has(key))) unavailable()
  return prior
}

export function readRotationCohort(db, organizationId, snapshot) {
  const checkBinding = createActiveBindingGuard(db, organizationId)
  const rows = db.prepare(`
    SELECT i.id, i.generation, i.fingerprint, i.sequence, i.received_at,
      a.site, a.binding, c.suspended, c.revision AS control_revision, o.active AS outage
    FROM installation i
    LEFT JOIN assignment a ON a.id = i.id AND a.generation = i.generation
    LEFT JOIN report_control c ON c.id = i.id AND c.generation = i.generation
    LEFT JOIN site_review_outage o ON o.site = a.site
    WHERE i.active = 1 ORDER BY i.id
  `).all()
  if (rows.length !== db.prepare('SELECT count(*) AS count FROM assignment').get().count) unavailable()
  const bindings = new Set()
  const byId = new Map()
  for (const row of rows) {
    if (!isDeviceId(row.id) || byId.has(row.id) || !positive(row.generation) ||
        (typeof row.site !== 'string' || !row.site.trim()) || !isOperationId(row.binding) || bindings.has(row.binding) ||
        typeof row.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(row.fingerprint) ||
        ![0, 1].includes(row.outage) ||
        (row.control_revision === null ? row.suspended !== null :
          !positive(row.control_revision) || ![0, 1].includes(row.suspended))) unavailable()
    checkBinding(row)
    bindings.add(row.binding)
    byId.set(row.id, row)
  }

  const hosts = new Map()
  if (snapshot === undefined) {
    for (const row of rows) hosts.set(row.id, true)
  } else {
    const current = snapshot(organizationId)
    if (current?.organizationId !== organizationId || !Array.isArray(current.hosts) ||
        current.hosts.length !== rows.length) unavailable()
    for (const host of current.hosts) {
      const row = byId.get(host?.id)
      if (!row || hosts.has(host.id) || host.generation !== row.generation ||
          host.site !== row.site || host.binding !== row.binding ||
          typeof host.connected !== 'boolean') unavailable()
      hosts.set(host.id, host.connected)
    }
  }
  return {
    rows,
    hosts: rows.map(({ id, generation }) => ({ organizationId, id, generation, connected: hosts.get(id) })),
  }
}

export function requireRotationAcknowledgements(db, rows, revision, now) {
  if (rows.length === 0 || !Number.isSafeInteger(now)) unavailable()
  const byBinding = new Map(rows.map(row => [row.binding, row]))
  const seen = new Set()
  for (const report of db.prepare('SELECT * FROM trust_rollout_observation').all()) {
    const row = byBinding.get(report.binding)
    if (!row) {
      // Replaced bindings may retain history. They cannot satisfy a current installation.
      continue
    }
    if (seen.has(row.binding) || report.id !== row.id || report.site !== row.site ||
        report.generation !== row.generation || report.revision !== revision || report.status !== 'target' ||
        !positive(report.sequence) || report.sequence !== row.sequence || report.received_at !== row.received_at ||
        row.suspended === 1 || row.outage === 1) unavailable()
    const received = timestamp(report.received_at)
    if (received > now || now - received > 180_000) unavailable()
    seen.add(row.binding)
  }
  if (seen.size !== rows.length) unavailable()
}

export function requireTrustedTermination(reader, issuer, identity) {
  if (typeof issuer !== 'string' || issuer.length === 0 || typeof reader !== 'function') unavailable()
  const expected = { ...identity, issuer }
  if (!isDeepStrictEqual(reader(Object.freeze({ ...expected })), expected)) unavailable()
}
