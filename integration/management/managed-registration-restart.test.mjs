import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { approver, enrollmentFixture, operator, organization } from './enrollment-fleet-fixture.mjs'
import { enrollmentRoutes } from './enrollment-fleet.mjs'
import { resumeManagedEnrollment } from './enrollment-resume.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { createRestartableEnrollment } from './managed-enrollment-rollout.mjs'
import { createManagedRegistration } from './managed-registration.mjs'

test('fresh registries and adapter recover the stored first receipt and reject withdrawn approval', async t => {
  const fleet = enrollmentFixture(t, 2, { clock: start })
  const install = enrollmentFixture(t, 0)
  const [entry, replacement] = fleet.entries
  let enrollment = fleet.registry
  let reports = install.registry
  const routes = enrollmentRoutes(t, fleet)
  const { id, spkiSha256 } = entry.candidate
  const { revision } = enrollment.enrollmentReview(approver, id)
  const approved = enrollment.enrollmentReview(approver, id, { action: 'approve', revision, spkiSha256 })
  const issuer = syntheticKey()
  const trust = { ...approved, generation: entry.device.generation, issuerSpki: issuer.spki }
  const { source } = signedBootstrap(trust, issuer)
  let candidate = { id, spkiSha256, organizationId: organization.id, siteId: entry.asset.site,
    generation: entry.device.generation, revision: approved.revision, device: { ...entry.device } }

  const sql = new DatabaseSync(install.db, { readOnly: true })
  t.after(() => sql.close())
  const readActive = sql.prepare(`
    SELECT o.id AS organizationId, a.id, a.site AS siteId, i.generation, i.fingerprint
    FROM assignment AS a JOIN installation AS i ON a.id = i.id AND a.generation = i.generation
    CROSS JOIN organization AS o WHERE a.id = ? AND i.active = 1
  `)
  let applied
  let writes = 0
  function options() {
    return {
      registry: enrollment, operator, id, source, deviceSpki: entry.check({}).publicKey,
      readTrust: () => trust, signProof: entry.proof, signCheck: entry.check, ...routes,
      reportRegistry: () => reports, report: entry.report,
      ...createManagedRegistration({
        enrollmentRegistry: () => enrollment, operator, readCandidate: () => candidate,
        readBootstrap: () => ({ source, trust, deviceSpki: entry.check({}).publicKey }),
        applyDevice(device, binding) {
          const next = { device, binding }
          reports = install.open([], [next])
          applied = JSON.stringify(next)
          writes++
        },
        readInstallation(deviceId) {
          const stored = applied && JSON.parse(applied).binding
          const row = readActive.get(deviceId)
          return stored && row && { revision: stored.revision, spkiSha256: stored.spkiSha256, ...row }
        },
      }),
    }
  }

  let intent
  const original = await createRestartableEnrollment(options(), value => { intent = JSON.stringify(value) }).run()
  assert.equal(original.state, 'completed')
  assert.ok(intent)
  enrollment = fleet.open(fleet.entries, [])
  reports = install.open([], [JSON.parse(applied)])
  const restarted = options()
  assert.deepEqual(await resumeManagedEnrollment(restarted, JSON.parse(intent)), original)
  const { binding } = JSON.parse(intent)
  assert.deepEqual(restarted.requestRegistration(binding), restarted.readRegistration(id))
  assert.equal(writes, 1)
  assert.equal(sql.prepare('SELECT count(*) AS n FROM first_receipt').get().n, 1)

  const revoked = enrollment.enrollmentReview(approver, id, {
    action: 'revoke', revision: approved.revision, spkiSha256,
  })
  assert.equal(revoked.state, 'revoked')
  enrollment = fleet.open(fleet.entries, [])
  assert.equal(options().readRegistration(id), null)
  assert.equal(options().requestRegistration(binding), null)
  assert.deepEqual(await resumeManagedEnrollment(options(), JSON.parse(intent)),
    { state: 'pending', reason: 'trust-unconfirmed', consumed: null })

  // Trusted config withdrawal retires the actual installation and its report credential.
  reports = install.open([], [])
  applied = undefined
  assert.equal(readActive.get(id), undefined)
  assert.throws(() => reports.report(entry.device.fingerprint, { ...entry.report, sequence: 2 }),
    { status: 403, code: 'forbidden' })

  const rotated = { ...entry, candidate: { ...replacement.candidate, id } }
  enrollment = fleet.open([rotated], [])
  const current = enrollment.enrollmentReview(approver, id)
  assert.equal(current.state, 'pending')
  assert.notEqual(current.revision, approved.revision)
  const next = enrollment.enrollmentReview(approver, id, {
    action: 'approve', revision: current.revision, spkiSha256: rotated.candidate.spkiSha256,
  })
  assert.equal(next.state, 'approved')
  candidate = { ...candidate, generation: 2, revision: next.revision, spkiSha256: next.spkiSha256,
    device: { ...entry.device, generation: 2, fingerprint: replacement.device.fingerprint } }
  assert.equal(options().requestRegistration({
    ...binding, revision: next.revision, generation: 2, spkiSha256: next.spkiSha256,
  }), null)
  assert.equal(options().requestRegistration(binding), null)
  assert.equal(options().readRegistration(id), null)
  assert.equal(readActive.get(id), undefined)
  assert.equal(writes, 1)
})
