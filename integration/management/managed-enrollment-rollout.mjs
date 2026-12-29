// Synthetic integration fixture. All registration and policy inputs stay local.
import { DatabaseSync } from 'node:sqlite'
import { approver, enrollmentFixture, operator } from './enrollment-fleet-fixture.mjs'
import { enrollmentRoutes } from './enrollment-fleet.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { captureEnrollmentIntent } from './enrollment-resume.mjs'
import { createManagedEnrollment } from './managed-enrollment.mjs'

export function createRestartableEnrollment(options, saveIntent) {
  return createManagedEnrollment({ ...options, ...captureEnrollmentIntent(options, saveIntent) })
}

export function offlineEnrollmentFixture(t) {
  const fleet = enrollmentFixture(t, 2, { clock: start })
  const installation = enrollmentFixture(t, 0)
  const routes = enrollmentRoutes(t, fleet)
  const [entry, other] = fleet.entries
  const { id, spkiSha256 } = entry.candidate
  const { registry } = fleet
  const pending = registry.enrollmentReview(approver, id)
  const approved = registry.enrollmentReview(approver, id, {
    action: 'approve', revision: pending.revision, spkiSha256,
  })
  const issuer = syntheticKey()
  const trust = { ...approved, issuerSpki: issuer.spki, generation: entry.device.generation }
  const { source } = signedBootstrap(trust, issuer)
  const deviceSpki = entry.check({}).publicKey
  const enrollmentDb = new DatabaseSync(fleet.db, { readOnly: true })
  const installationDb = new DatabaseSync(installation.db, { readOnly: true })
  t.after(() => {
    enrollmentDb.close()
    installationDb.close()
  })
  const active = installationDb.prepare(`
    SELECT o.id AS organizationId, a.id, a.site AS siteId, i.generation, i.fingerprint
    FROM assignment AS a JOIN installation AS i ON a.id = i.id AND a.generation = i.generation
    CROSS JOIN organization AS o WHERE a.id = ? AND i.active = 1
  `)
  const calls = { proof: 0, issue: 0, check: 0, registration: 0, report: 0 }
  let policy = trust
  let reports = installation.registry
  let registrationIdentity
  let lostIssue = false
  let lostCheck = false
  let lastCheck
  let codeAbsentFromPackage = false
  const logs = ['log', 'info', 'warn', 'error', 'debug']
    .map(method => t.mock.method(console, method, () => {}))

  const options = {
    registry, operator, id, source, deviceSpki, readTrust: () => policy,
    signProof(challenge) {
      calls.proof++
      return entry.proof(challenge)
    },
    signCheck: entry.check,
    async issue(...args) {
      calls.issue++
      const result = await routes.issue(...args)
      const code = result.body?.code
      codeAbsentFromPackage = typeof code === 'string' && /^[a-f0-9]{32}$/.test(code) &&
        !source.includes(code)
      if (lostIssue) throw new Error('Synthetic issuance response lost')
      return result
    },
    async check(body) {
      calls.check++
      lastCheck = body
      const result = await routes.check(body)
      if (lostCheck) throw new Error('Synthetic consumption response lost')
      return result
    },
    // A request alone has no effect on the independently configured installation.
    requestRegistration() { calls.registration++ },
    readRegistration(deviceId) {
      const row = active.get(deviceId)
      return row && { ...row, ...registrationIdentity }
    },
    reportRegistry: () => ({
      detail: reports.detail,
      report(...args) {
        calls.report++
        return reports.report(...args)
      },
    }),
    report: entry.report,
  }

  return {
    options, entry, other, issuer, trust, calls,
    attempt: overrides => createManagedEnrollment({ ...options, ...overrides }),
    setTrust(value) { policy = value },
    rotateCandidate() {
      const candidate = { ...other.candidate, id }
      const rotatedRegistry = fleet.open([{ asset: entry.asset, candidate }], [])
      const review = rotatedRegistry.enrollmentReview(approver, id)
      return { registry: rotatedRegistry, review }
    },
    revoke() {
      return registry.enrollmentReview(approver, id, {
        action: 'revoke', revision: approved.revision, spkiSha256,
      }).state
    },
    configureInstallation(device = entry.device, identity = trust) {
      reports = installation.open([], [{ device }])
      const { revision, spkiSha256 } = identity
      registrationIdentity = { revision, spkiSha256 }
    },
    loseIssuanceResponse() { lostIssue = true },
    loseCheckResponse() { lostCheck = true },
    async replay() {
      const response = await routes.check(lastCheck)
      return response.status
    },
    audit: () => enrollmentDb.prepare('SELECT result FROM enrollment_code_audit ORDER BY rowid').all()
      .map(({ result }) => result),
    installations: () => installationDb.prepare('SELECT count(*) AS n FROM installation').get().n,
    receipts: () => installationDb.prepare('SELECT count(*) AS n FROM first_receipt').get().n,
    codeAbsentFromPackage: () => codeAbsentFromPackage,
    silent: () => logs.every(log => log.mock.callCount() === 0),
  }
}
