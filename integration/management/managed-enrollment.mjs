import { validateInstallerBootstrap } from './installer-trust.mjs'

const scope = ['id', 'organizationId', 'siteId', 'revision']
const identity = [...scope, 'generation', 'spkiSha256']
const matches = (actual, expected, fields) =>
  actual != null && fields.every(field => actual[field] === expected[field])
const checkFailures = new Map([[400, 'check-invalid'], [403, 'check-denied'],
  [404, 'check-unavailable'], [429, 'rate-limited']])

// One in-memory attempt. Adapters return the existing issue/check response shape.
// The registration writer and authoritative reader are separate dependencies.
export function createManagedEnrollment({
  registry, operator, id, source, deviceSpki, readTrust, signProof, signCheck,
  issue, check, requestRegistration, readRegistration, reportRegistry, report,
  now = Date.now,
}) {
  let binding, issued, consumedAt, checkAttemptedAt, registrationRequested
  let initial, operation, terminal

  const pending = reason => ({
    state: 'pending', reason,
    consumed: consumedAt !== undefined ? true : (checkAttemptedAt === undefined ? false : null),
  })
  const rejected = reason => ({ state: 'rejected', reason, consumed: false })

  async function currentBootstrap() {
    const trusted = await readTrust(id)
    const verified = validateInstallerBootstrap(source, trusted, deviceSpki, now())
    return verified?.id === id ? verified : null
  }

  function approved() {
    const review = registry.enrollmentReview(operator, id)
    return review.state === 'approved' && matches(review, binding, [...scope, 'spkiSha256'])
  }

  function firstReceipt() {
    return reportRegistry().detail(operator, id, false, false, false, false, false, false, true)
      .device.firstReceipt
  }

  async function reconcileProgress() {
    let reason = 'consumption-unconfirmed'
    try {
      if (consumedAt === undefined) {
        if (!issued || checkAttemptedAt === undefined) return pending(reason)
        const status = registry.enrollmentCodeStatus(operator, id)
        const consumed = Date.parse(status.consumedAt)
        if (!matches(status, issued, [...scope, 'verifiedAt', 'issuedAt', 'expiresAt']) ||
            status.state !== 'consumed' || !Number.isFinite(consumed) ||
            consumed < checkAttemptedAt || consumed >= binding.expiresAt || consumed > now()) {
          return pending(reason)
        }
        consumedAt = consumed
      }

      reason = 'trust-unconfirmed'
      if (!matches(await currentBootstrap(), binding, identity) || !approved()) return pending(reason)
      if (!registrationRequested) {
        reason = 'registration-unconfirmed'
        registrationRequested = true
        try {
          await requestRegistration({ ...binding })
        } catch {
          // Commit may have happened before the writer lost its response.
        }
      }

      reason = 'registration-unconfirmed'
      const registered = await readRegistration(id)
      if (!matches(registered, binding, identity) ||
          typeof registered.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(registered.fingerprint)) {
        return pending(reason)
      }
      reason = 'trust-unconfirmed'
      if (!matches(await currentBootstrap(), binding, identity) || !approved()) return pending(reason)
      reason = 'first-report-unconfirmed'
      let receipt = firstReceipt()
      if (receipt === null) {
        try {
          reportRegistry().report(registered.fingerprint, { ...report, id, generation: binding.generation })
        } catch {
          // Read the receipt even when the report response is lost.
        }
        receipt = firstReceipt()
      }
      const receivedAt = Date.parse(receipt?.receivedAt)
      if (receipt?.generation !== binding.generation || receipt?.sequence !== report.sequence ||
          !Number.isFinite(receivedAt) || receivedAt < consumedAt || receivedAt > now()) {
        return pending(reason)
      }
      terminal = { state: 'completed', consumed: true, firstReceipt: {
        generation: receipt.generation, sequence: receipt.sequence, receivedAt: receipt.receivedAt,
      } }
      return terminal
    } catch {
      return pending(reason)
    }
  }

  async function start() {
    let reason = 'bootstrap-rejected'
    try {
      binding = await currentBootstrap()
      if (!binding) return rejected(reason)
      reason = 'approval-mismatch'
      if (!approved()) return rejected(reason)
      reason = 'proof-rejected'
      const { revision } = binding
      const challenge = registry.enrollmentProof(operator, id, { action: 'challenge', revision })
      if (challenge.state !== 'pending' || !matches(challenge, binding, scope)) return rejected(reason)
      const verified = registry.enrollmentProof(operator, id, signProof(challenge))
      if (verified.state !== 'verified' || !matches(verified, binding, scope)) return rejected(reason)

      reason = 'issuance-unconfirmed'
      const { verifiedAt } = verified
      const response = await issue(id, { revision, verifiedAt })
      const receipt = response?.body
      if (response?.status !== 200 || !matches(receipt, binding, scope) || receipt.verifiedAt !== verifiedAt ||
          !Number.isFinite(Date.parse(receipt.issuedAt)) || !Number.isFinite(Date.parse(receipt.expiresAt))) {
        return pending(reason)
      }
      const { issuedAt, expiresAt, code } = receipt
      issued = { id, organizationId: binding.organizationId, siteId: binding.siteId,
        revision, verifiedAt, issuedAt, expiresAt }

      reason = 'trust-unconfirmed'
      if (!matches(await currentBootstrap(), binding, identity) || !approved()) return pending(reason)
      reason = 'check-unconfirmed'
      const request = signCheck({ ...issued, code })
      const attempted = now()
      if (attempted < binding.issuedAt || attempted >= binding.expiresAt ||
          attempted < Date.parse(issuedAt) || attempted >= Date.parse(expiresAt)) {
        return pending('check-window-closed')
      }
      checkAttemptedAt = attempted
      try {
        const result = await check(request)
        if (checkFailures.has(result?.status)) return rejected(checkFailures.get(result.status))
      } catch {
        // The consumption result must be recovered without submitting the code again.
      }
      return reconcileProgress()
    } catch {
      return reason === 'bootstrap-rejected' || reason === 'approval-mismatch' || reason === 'proof-rejected'
        ? rejected(reason) : pending(reason)
    }
  }

  return {
    run() {
      if (!initial) {
        initial = operation = start().then(result => {
          if (result.state === 'rejected') terminal = result
          return result
        })
      }
      return initial
    },
    reconcile() {
      if (!operation) return Promise.resolve(rejected('attempt-not-started'))
      operation = operation.then(() => terminal ?? reconcileProgress())
      return operation
    },
  }
}
