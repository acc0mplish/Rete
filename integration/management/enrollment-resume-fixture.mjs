import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { approver, enrollmentFixture, operator } from './enrollment-fleet-fixture.mjs'
import { enrollmentRoutes } from './enrollment-fleet.mjs'
import { resumeManagedEnrollment } from './enrollment-resume.mjs'
import { signedBootstrap, start, syntheticKey } from './installer-trust-fixture.mjs'
import { createRestartableEnrollment } from './managed-enrollment-rollout.mjs'

function database(path, action, readOnly = true) {
  const db = new DatabaseSync(path, { readOnly })
  try {
    return action(db)
  } finally {
    db.close()
  }
}

export function resumeFixture(t) {
  const fleet = enrollmentFixture(t, 2, { clock: start })
  const installation = enrollmentFixture(t, 0)
  const [entry, other] = fleet.entries
  const { id, spkiSha256 } = entry.candidate
  const issuer = syntheticKey()
  const routes = enrollmentRoutes(t, fleet)
  let registry = fleet.registry
  let reports = installation.registry
  let registered = []
  let planned = fleet.entries
  const review = registry.enrollmentReview(approver, id)
  const approved = registry.enrollmentReview(approver, id, {
    action: 'approve', revision: review.revision, spkiSha256,
  })
  const trust = { ...approved, generation: entry.device.generation, issuerSpki: issuer.spki }
  const { source } = signedBootstrap(trust, issuer)
  const deviceSpki = entry.check({}).publicKey
  const logMocks = ['log', 'info', 'warn', 'error', 'debug'].map(method => t.mock.method(console, method, () => {}))

  database(installation.db, db => db.exec(`
    CREATE TABLE resume_intent (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), payload TEXT NOT NULL);
    CREATE TABLE registration_lineage (
      id TEXT, generation INTEGER, fingerprint TEXT, revision TEXT, spkiSha256 TEXT,
      PRIMARY KEY (id, generation, fingerprint)
    );
  `), false)

  const readIntent = () => database(installation.db, db =>
    JSON.parse(db.prepare('SELECT payload FROM resume_intent WHERE singleton = 1').get()?.payload ?? 'null'))
  function saveIntent(intent) {
    database(installation.db, db => db.prepare('INSERT INTO resume_intent VALUES (1, ?)').run(JSON.stringify(intent)), false)
  }

  function readRegistration(deviceId) {
    return database(installation.db, db => db.prepare(`
      SELECT o.id AS organizationId, a.id, a.site AS siteId, i.generation, i.fingerprint,
             lineage.revision, lineage.spkiSha256
      FROM assignment a
      JOIN installation i ON a.id = i.id AND a.generation = i.generation
      JOIN registration_lineage lineage ON lineage.id = i.id AND lineage.generation = i.generation
        AND lineage.fingerprint = i.fingerprint
      CROSS JOIN organization o
      WHERE a.id = ? AND i.active = 1
    `).get(deviceId))
  }

  const calls = { issue: 0, check: 0, commit: 0 }
  const unexpected = t.mock.fn(() => { throw new Error('Unexpected enrollment write') })
  const readOptions = () => ({
    registry, operator, id, source, deviceSpki, readTrust: () => trust, readRegistration,
    reportRegistry: () => ({ detail: reports.detail, report: unexpected }), report: entry.report,
  })

  return {
    id, entry, other, issuer, trust, calls, readIntent, unexpected,
    registry: () => registry,
    async interrupt(stage) {
      const attempt = createRestartableEnrollment({
        ...readOptions(),
        registry: {
          enrollmentReview: registry.enrollmentReview,
          enrollmentProof: registry.enrollmentProof,
          enrollmentCodeStatus() { throw new Error('Simulated process stopped') },
        },
        signProof: entry.proof, signCheck: entry.check,
        async issue(...args) {
          calls.issue++
          const result = await routes.issue(...args)
          if (stage === 'issue-response') throw new Error('Simulated issuance response loss')
          return result
        },
        async check(body) {
          calls.check++
          if (stage === 'before-request') throw new Error('Simulated interruption before dispatch')
          const result = await routes.check(body)
          if (result.status === 200) calls.commit++
          throw new Error('Simulated consumption response loss')
        },
        requestRegistration: unexpected,
      }, intent => {
        if (stage === 'before-save') throw new Error('Simulated interruption before intent commit')
        saveIntent(intent)
      })
      return attempt.run()
    },
    restart() {
      registry = fleet.open(planned, [])
      reports = installation.open([], registered)
    },
    resume(overrides = {}, intent = readIntent()) {
      return resumeManagedEnrollment({
        ...readOptions(),
        signProof: unexpected, signCheck: unexpected, issue: unexpected, check: unexpected,
        requestRegistration: unexpected, ...overrides,
      }, intent)
    },
    revoke() {
      return registry.enrollmentReview(approver, id, {
        action: 'revoke', revision: approved.revision, spkiSha256,
      })
    },
    replaceCandidate() {
      const candidate = { ...other.candidate, id }
      planned = [{ asset: entry.asset, candidate }]
      registry = fleet.open(planned, [])
      const pending = registry.enrollmentReview(approver, id)
      return registry.enrollmentReview(approver, id, {
        action: 'approve', revision: pending.revision, spkiSha256: candidate.spkiSha256,
      })
    },
    install(device = entry.device, binding = trust) {
      registered = [{ device }]
      reports = installation.open([], registered)
      database(installation.db, db => db.prepare('INSERT INTO registration_lineage VALUES (?, ?, ?, ?, ?)')
        .run(device.id, device.generation, device.fingerprint, binding.revision, binding.spkiSha256), false)
    },
    report() {
      reports.report(entry.device.fingerprint, entry.report)
    },
    audit: () => database(fleet.db, db => db.prepare(
      'SELECT result FROM enrollment_code_audit ORDER BY rowid',
    ).all().map(row => row.result)),
    counts: () => database(installation.db, db => ({
      installations: db.prepare('SELECT count(*) AS n FROM installation').get().n,
      receipts: db.prepare('SELECT count(*) AS n FROM first_receipt').get().n,
    })),
    assertSilent() {
      assert.equal(logMocks.every(log => log.mock.callCount() === 0), true)
    },
  }
}
