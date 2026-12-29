import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  approvedRegistrationFixture, insideWallWindow, openReadOnly, requireEvidence,
} from './enrollment-paced-receipts.mjs'
import { approver, enrollmentFixture, operator } from '../enrollment-fleet-fixture.mjs'
import { enrollmentRoutes } from '../enrollment-fleet.mjs'
import { syntheticKey } from '../installer-trust-fixture.mjs'
import { createManagedEnrollment } from '../managed-enrollment.mjs'

const minute = 60_000
const spacing = 12_300
const lifetime = 10 * minute
const fleetSize = 100
const minimum = 95
const duration = 30 * minute

export function maxAttemptsInMinute(timestamps) {
  let first = 0
  let maximum = 0
  for (const [index, time] of timestamps.entries()) {
    requireEvidence(Number.isSafeInteger(time) && time >= 0 &&
      (index === 0 || time >= timestamps[index - 1]), 'attempt-clock')
    while (time - timestamps[first] >= minute) first++
    maximum = Math.max(maximum, index - first + 1)
  }
  return maximum
}

export const nextCheckAt = previousCompletedAt => previousCompletedAt + spacing

function pending(result, reason = 'registration-unconfirmed') {
  requireEvidence(result.state === 'pending' && result.reason === reason &&
    result.consumed === true, 'pending-registration')
}

async function runFull(cleanup) {
  const start = Date.now()
  const started = performance.now()
  const deadline = start + duration
  const fleet = enrollmentFixture(cleanup, fleetSize)
  const routes = enrollmentRoutes(cleanup, fleet)
  const enrollmentDb = openReadOnly(cleanup, fleet.db)
  const registration = approvedRegistrationFixture(cleanup)
  const issuer = syntheticKey()
  const codes = new Set()
  const nonces = new Set()
  const requested = new Set()
  const attempts = []
  const checks = []
  let previousCompletedAt = -Infinity
  let accepted = 0
  let replay

  async function waitForSlot() {
    let remaining
    while ((remaining = nextCheckAt(previousCompletedAt) - performance.now()) > 0) {
      requireEvidence(Date.now() + remaining < deadline, 'check-deadline')
      await sleep(remaining)
    }
    requireEvidence(Date.now() < deadline, 'check-deadline')
  }

  async function submit(body, expectedStatus) {
    const at = Date.now()
    requireEvidence(performance.now() >= nextCheckAt(previousCompletedAt) && at < deadline, 'check-slot')
    checks.push(at)
    requireEvidence(maxAttemptsInMinute(checks) <= 5, 'check-budget')
    const response = await routes.check(body)
    previousCompletedAt = performance.now()
    requireEvidence(response.status === expectedStatus &&
      response.headers['Cache-Control'] === 'no-store' &&
      (expectedStatus === 200 ? response.body?.consumed === true : response.body?.code === 'forbidden'),
    'check-response')
    accepted += Number(expectedStatus === 200)
    return response
  }

  for (const [index, original] of fleet.entries.entries()) {
    // Wait before proof and issuance so pacing never ages a newly issued code.
    await waitForSlot()
    const { id, spkiSha256 } = original.candidate
    const review = fleet.registry.enrollmentReview(approver, id)
    const device = index === minimum ? { ...original.device, generation: 2,
      fingerprint: createHash('sha256').update(id + ':2').digest('hex') } : original.device
    const entry = { ...original, device }
    function attemptFor(revision) {
      const { organizationId, siteId } = review
      const { generation } = device
      const issuedAt = Date.now()
      const payload = ['rete-managed-bootstrap-v1', organizationId, siteId, id, generation,
        revision, spkiSha256, issuedAt, deadline + minute]
      const policy = { id, organizationId, siteId, generation, revision, spkiSha256,
        issuerSpki: issuer.spki, state: 'approved' }
      return createManagedEnrollment({
        registry: fleet.registry, operator, id,
        source: JSON.stringify([payload, issuer.sign(payload)]),
        deviceSpki: entry.check({}).publicKey,
        readTrust: () => policy,
        signProof(challenge) {
          requireEvidence(typeof challenge.nonce === 'string' && challenge.nonce.length > 0 &&
            !nonces.has(challenge.nonce), 'fresh-proof')
          nonces.add(challenge.nonce)
          return entry.proof(challenge)
        },
        signCheck: entry.check,
        async issue(...args) {
          const before = Date.now()
          const response = await routes.issue(...args)
          const after = Date.now()
          const { code, issuedAt, expiresAt } = response.body ?? {}
          requireEvidence(response.status === 200 && response.headers['Cache-Control'] === 'no-store' &&
            /^[a-f0-9]{32}$/.test(code) && insideWallWindow(issuedAt, before, after) &&
            Date.parse(expiresAt) - Date.parse(issuedAt) === lifetime, 'issuance')
          const digest = createHash('sha256').update(code).digest('hex')
          requireEvidence(!codes.has(digest), 'distinct-code')
          codes.add(digest)
          return response
        },
        async check(body) {
          if (index === fleetSize - 1) replay = body
          return submit(body, 200)
        },
        requestRegistration() { requested.add(id) },
        readRegistration: registration.read,
        reportRegistry: registration.registry,
        report: entry.report,
      })
    }
    if (index === 0) {
      const denied = await attemptFor(review.revision).run()
      requireEvidence(denied.state === 'rejected' && denied.reason === 'approval-mismatch' &&
        denied.consumed === false && codes.size === 0 && checks.length === 0 &&
        nonces.size === 0 && requested.size === 0, 'approval-denial')
    }
    const { revision, state } = fleet.registry.enrollmentReview(approver, id, {
      action: 'approve', revision: review.revision, spkiSha256,
    })
    requireEvidence(state === 'approved', 'approval')
    entry.registration = { revision, spkiSha256 }
    const attempt = attemptFor(revision)
    pending(await attempt.run())
    attempts.push({ entry, attempt })
  }
  requireEvidence(codes.size === fleetSize && nonces.size === fleetSize && checks.length === fleetSize &&
    accepted === fleetSize && requested.size === fleetSize && registration.installations() === 0 && registration.receipts() === 0,
  'initial-pending')
  const audited = enrollmentDb.prepare(`
    SELECT id, result FROM enrollment_code_audit WHERE result IN ('issued', 'consumed') ORDER BY rowid
  `).all()
  requireEvidence(audited.length === fleetSize * 2 && attempts.every(({ entry }, index) => {
    const [issue, consume] = audited.slice(index * 2, index * 2 + 2)
    return issue.id === entry.asset.id && consume.id === issue.id &&
      issue.result === 'issued' && consume.result === 'consumed'
  }), 'consumption-audit')
  const initial = attempts.slice(0, minimum)
  const followups = attempts.slice(minimum)
  const previous = fleet.entries[minimum].device
  registration.configure([...initial.map(({ entry }) => entry), { ...followups[0].entry, device: previous }])
  requireEvidence(registration.read(previous.id)?.generation === previous.generation, 'previous-installation')
  for (const { entry, attempt } of initial) await registration.verify(attempt, entry, deadline)
  for (const { attempt } of followups) pending(await attempt.reconcile())
  requireEvidence(registration.receipts() === minimum, 'pending-receipts')

  registration.configure(attempts.map(({ entry }) => entry))
  for (const { entry, attempt } of followups) await registration.verify(attempt, entry, deadline)
  await waitForSlot()
  await submit(replay, 403)
  replay = undefined
  for (const { attempt } of attempts) {
    requireEvidence((await attempt.reconcile()).state === 'completed', 'duplicate-reconcile')
  }
  const elapsedMs = Math.ceil(performance.now() - started)
  requireEvidence(Date.now() <= deadline && elapsedMs <= duration && registration.receipts() === fleetSize &&
    registration.installations() === fleetSize && checks.length === fleetSize + 1, 'terminal-counts')
  return { ok: true, elapsedMs, packages: fleetSize, checks: checks.length, initialReceipts: minimum,
    followupReceipts: followups.length, replayDenied: 1, maxAttemptsPerMinute: maxAttemptsInMinute(checks) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== '--full') {
    process.stderr.write('Usage: node integration/management/tests/enrollment-paced.mjs --full\n')
    process.exitCode = 2
  } else {
    const callbacks = []
    let summary
    try {
      summary = await runFull({ after: callback => callbacks.push(callback) })
    } catch {
      process.exitCode = 1
    } finally {
      for (const callback of callbacks.reverse()) {
        try { callback() } catch { process.exitCode = 1 }
      }
    }
    process.stdout.write(JSON.stringify(process.exitCode ? { ok: false } : summary) + '\n')
  }
}
