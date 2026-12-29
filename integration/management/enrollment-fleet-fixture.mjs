import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRegistry } from './registry.mjs'

export const organization = { id: 'synthetic-org', label: 'Synthetic organization' }
export const approver = {
  id: 'reviewer', label: 'Reviewer', role: 'admin', issuer: 'synthetic', subject: 'reviewer', sites: [],
}
export const operator = { ...approver, id: 'operator', label: 'Operator', subject: 'operator' }
export const viewer = { ...operator, id: 'viewer', label: 'Viewer', subject: 'viewer', role: 'viewer' }
export const forbidden = { status: 403, code: 'forbidden' }

function deviceFixture(index) {
  const id = 'synthetic-' + String(index + 1).padStart(3, '0')
  const asset = { id, name: id, site: 'site' }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spki = publicKey.export({ format: 'der', type: 'spki' })
  const spkiSha256 = createHash('sha256').update(spki).digest('hex')
  const signature = fields => sign(null, Buffer.from(JSON.stringify(fields)), privateKey).toString('base64url')
  const fingerprint = Buffer.from(id + ':1').toString('hex').padEnd(64, '0')

  return {
    asset, candidate: { id, spkiSha256 }, device: { ...asset, generation: 1, fingerprint },
    report: { id, generation: 1, sequence: 1, os: 'linux', version: '1.0.0' },
    proof({ organizationId, siteId, revision, nonce, expiresAt }) {
      return {
        action: 'verify', revision, nonce, publicKey: spki.toString('base64url'),
        signature: signature(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt]),
      }
    },
    check({ id, organizationId, siteId, revision, code }) {
      return {
        id, organizationId, siteId, revision, code, publicKey: spki.toString('base64url'),
        signature: signature(['rete-development-enrollment-code-v1', organizationId, siteId, id, revision, code]),
      }
    },
  }
}

export function enrollmentFixture(t, size, { clock, enabled = true } = {}) {
  if (clock !== undefined) t.mock.timers.enable({ apis: ['Date'], now: clock })
  const directory = mkdtempSync(join(tmpdir(), 'rete-fleet-'))
  const db = join(directory, 'registry.sqlite')
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const entries = Array.from({ length: size }, (_, index) => deviceFixture(index))
  let registry

  function open(planned, registered) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, organization, members: [approver, operator, viewer],
      sites: [{ id: 'site', label: 'Synthetic site' }], developmentEnrollmentCodes: enabled,
      devices: registered.map(entry => entry.device),
      plannedAssets: planned.map(entry => entry.asset),
      enrollmentCandidates: planned.map(entry => entry.candidate),
    })
    return registry
  }

  return { db, entries, registry: open(entries, []), open }
}

export function approveAndProve(registry, { candidate, proof }) {
  const { id, spkiSha256 } = candidate
  const { revision } = registry.enrollmentReview(approver, id)
  const approved = registry.enrollmentReview(approver, id, { action: 'approve', revision, spkiSha256 })
  assert.equal(approved.state, 'approved')
  const question = registry.enrollmentProof(operator, id, { action: 'challenge', revision: approved.revision })
  const verified = registry.enrollmentProof(operator, id, proof(question))
  assert.equal(verified.state, 'verified')
  return { revision: verified.revision, verifiedAt: verified.verifiedAt }
}
