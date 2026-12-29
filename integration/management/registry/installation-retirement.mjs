import { installationRequest, positiveInteger, restoreInstallationHistory } from './installation-transitions.mjs'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

const rules = new Map([
  ['unmanage', {
    from: ['installed', 'paused', 'lost', 'awaiting-physical-check', 'disposed'],
    state: 'unmanaged', proof: 'operator-attestation',
  }],
  ['record-removal', {
    from: ['awaiting-physical-check', 'disposed', 'unmanaged'],
    state: 'removed', proof: 'removal-attestation',
  }],
  ['retire', {
    from: ['unmanaged', 'removed', 'disposed'],
    state: 'retired', proof: 'operator-attestation',
  }],
])

export const retirementEventConstraint = [...rules].map(([action, rule]) =>
  `(action = '${action}' AND state = '${rule.state}' AND proof_kind = '${rule.proof}')`).join(' OR ')

export function lifecycleRequest(input) {
  const rule = rules.get(input?.action)
  if (input?.action === 'delete-record') fail(409, 'installation-history-retained')
  if (!rule) return installationRequest(input)

  const invalid = () => fail(400, 'invalid-installation-event')
  if (Reflect.ownKeys(input).length !== 5 ||
      !['operationId', 'enrollmentSequence', 'expectedRevision', 'action', 'proof']
        .every(key => Object.hasOwn(input, key))) invalid()
  const { operationId, enrollmentSequence, expectedRevision, action, proof } = input
  if (!isOperationId(operationId) || !positiveInteger(enrollmentSequence) ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      expectedRevision >= Number.MAX_SAFE_INTEGER || !proof || typeof proof !== 'object' ||
      Reflect.ownKeys(proof).length !== 2 || !Object.hasOwn(proof, 'kind') ||
      !Object.hasOwn(proof, 'reference') || proof.kind !== rule.proof ||
      !isOperationId(proof.reference)) invalid()
  return { operationId, enrollmentSequence, expectedRevision, action, proofKind: proof.kind,
    proofReference: proof.reference, rule }
}

// Legacy actions are validated by the original journal reader. Once retirement
// begins, only further retirement actions can follow.
export function restoreLifecycleHistory(rows, key, binding, limit) {
  const operations = new Set()
  const proofs = new Set()
  let boundary
  function* legacy() {
    for (let row = rows.next().value; row; row = rows.next().value) {
      if (rules.has(row.action)) {
        boundary = row
        return
      }
      operations.add(row.operation_id)
      proofs.add(row.proof_reference)
      yield row
    }
  }

  try {
    const recent = restoreInstallationHistory(legacy(), key, binding, limit)
    const [organization, device, generation] = key
    let revision = recent[0]?.revision ?? 0
    let state = recent[0]?.state ?? 'installed'
    for (let row = boundary; row; row = rows.next().value) {
      const rule = rules.get(row.action)
      if (row.organization_id !== organization || row.id !== device || row.generation !== generation ||
          row.binding !== binding.binding || row.enrollment_sequence !== binding.sequence ||
          row.revision !== revision + 1 || !rule?.from.includes(state) || row.state !== rule.state ||
          row.proof_kind !== rule.proof || !isOperationId(row.operation_id) ||
          operations.has(row.operation_id) || !isOperationId(row.proof_reference) ||
          proofs.has(row.proof_reference)) fail(404, 'not-found')
      operations.add(row.operation_id)
      proofs.add(row.proof_reference)
      revision = row.revision
      state = row.state
      recent.unshift(row)
      if (recent.length > limit) recent.pop()
    }
    return recent
  } finally {
    rows.return?.()
  }
}

export function installationScopeAllows(access, organizationId, siteId) {
  if (!access || typeof access !== 'object' || access.organizationId !== organizationId ||
      !(access.allowedSites instanceof Set) || !access.allowedSites.has(siteId)) return false
  if (!('expiresAt' in access)) return true
  const { expiresAt } = access
  if (typeof expiresAt !== 'string') return false
  const expiry = Date.parse(expiresAt)
  return Number.isFinite(expiry) && new Date(expiry).toISOString() === expiresAt && Date.now() < expiry
}
