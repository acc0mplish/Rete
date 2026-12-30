import { createManagedEnrollment } from './managed-enrollment.mjs'
import { registrationAuthority } from './managed-registration.mjs'

const identity = ['id', 'organizationId', 'siteId', 'revision', 'spkiSha256', 'generation']
const fields = [...identity, 'fingerprint']
const proofs = new WeakMap()
const same = (a, b, keys) => a && b && keys.every(key => a[key] === b[key])
export function createRegistrationAttempt(options) {
  const { registry, operator, id, readRegistration, reportRegistry } = options
  let observed, authority, latest, issued
  const actorId = operator.id
  const attempt = createManagedEnrollment({
    ...options,
    async issue(...args) {
      const response = await options.issue(...args)
      const { verifiedAt, issuedAt, expiresAt } = response?.body ?? {}
      issued = { verifiedAt, issuedAt, expiresAt }
      return response
    },
    requestRegistration(binding) {
      const current = registrationAuthority(readRegistration, registry, operator, id)
      if (same(current, binding, identity) && same(current, issued, Object.keys(issued))) authority = current
      return options.requestRegistration(binding)
    },
    readRegistration(deviceId) {
      const active = readRegistration(deviceId)
      observed = active && { ...active }
      return active
    },
  })
  function remember(result) {
    if (latest === result) return result
    proofs.delete(latest)
    latest = result
    if (result.consumed === true && authority) {
      proofs.set(result, { registry, actorId, id, readRegistration, reportRegistry, authority,
        state: result.state, reason: result.reason, binding: observed, receipt: { ...result.firstReceipt } })
    }
    return result
  }
  let initial
  return {
    run: () => initial ??= attempt.run().then(remember),
    reconcile: () => attempt.reconcile().then(remember),
  }
}

function confirmed(registry, operator, id, result) {
  const proof = proofs.get(result)
  if (!proof || proof.registry !== registry || proof.actorId !== operator.id || proof.id !== id ||
      proof.state !== result.state || proof.reason !== result.reason) return false
  try {
    const active = proof.binding
    if (proof.state === 'pending' && proof.reason === 'registration-unconfirmed') return !active
    if (!same(active, proof.authority, fields)) return false
    const before = registrationAuthority(proof.readRegistration, registry, operator, id, true)
    if (!before || !same(before.authority, proof.authority, Object.keys(proof.authority)) ||
        !same(before.active, active, fields)) return false
    return reportConfirmed(proof, operator, id, result)
  } catch {
    return false
  }
}

function reportConfirmed(proof, operator, id, result) {
  try {
    const active = proof.binding
    const reports = proof.reportRegistry()
    const { device } = reports.detail(operator, id, false, false, false, false, false, false, true)
    if (device.id !== id || device.site.id !== active.siteId) return false
    if (proof.state === 'pending') {
      if (proof.reason !== 'first-report-unconfirmed' || device.firstReceipt !== null) return false
      const readiness = reports.reportReadiness(active.fingerprint, {
        id, generation: active.generation, localSequence: null,
      })
      return readiness.state === 'initial' && readiness.hasReport === false
    }
    return proof.receipt.generation === active.generation &&
      ['generation', 'sequence', 'receivedAt'].every(key =>
        device.firstReceipt?.[key] === proof.receipt[key] && result.firstReceipt?.[key] === proof.receipt[key])
  } catch {
    return false
  }
}

// Store follow-up on the enrollment registry while the asset is still planned
// there. The caller supplies the current exception revision for compare-and-set.
export function updateRegistrationFollowup(registry, operator, id, revision, result) {
  if (result?.consumed !== true || !confirmed(registry, operator, id, result)) return null
  const current = registry.enrollmentException(operator, id)
  const owned = current.reason === 'installation' && current.ownerId === operator.id
  if (!owned && (current.reason !== null || current.ownerId !== null)) return null
  const proof = proofs.get(result)
  if (!proof) return null
  const checked = registrationAuthority(proof.readRegistration, registry, operator, id, true)
  if (!checked || !same(checked.authority, proof.authority, Object.keys(proof.authority))) return null
  if (proof.binding ? !same(checked.active, proof.binding, fields) : checked.active !== null) return null
  // Installation lookup may itself deliver the first report.
  if (proof.binding && !reportConfirmed(proof, operator, id, result)) return null
  if (proofs.get(result) !== proof || proof.state !== result.state || proof.reason !== result.reason ||
      result.consumed !== true || operator.id !== proof.actorId) return null
  try {
    const review = registry.enrollmentReview(operator, id)
    const status = registry.enrollmentCodeStatus(operator, id)
    const scope = ['id', 'organizationId', 'siteId', 'revision']
    if (review?.state !== 'approved' || !same(review, proof.authority, [...scope, 'spkiSha256']) ||
        status?.state !== 'consumed' ||
        !same(status, proof.authority, [...scope, 'verifiedAt', 'issuedAt', 'expiresAt', 'consumedAt'])) return null
  } catch {
    return null
  }
  if (proof.state === 'completed' && owned) {
    const receipt = proof.receipt
    if (!same(result.firstReceipt, receipt, ['generation', 'sequence', 'receivedAt']) ||
        !Number.isSafeInteger(receipt?.generation) || receipt.generation < 1 ||
        !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1 ||
        typeof receipt.receivedAt !== 'string' || !Number.isFinite(Date.parse(receipt.receivedAt))) return null
    return registry.enrollmentException(operator, id, { revision, reason: null, retry: null })
  }
  if (proof.state === 'pending') {
    return registry.enrollmentException(operator, id, {
      revision, reason: 'installation', retry: 'ready',
    })
  }
  return null
}
