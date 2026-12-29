import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

const transitions = new Map([
  ['pause', { from: ['installed'], state: 'paused', proof: 'operator-attestation' }],
  ['mark-lost', { from: ['installed', 'paused', 'awaiting-physical-check'],
    state: 'lost', proof: 'operator-attestation' }],
  ['request-physical-check', { from: ['paused', 'lost'],
    state: 'awaiting-physical-check', proof: 'operator-attestation' }],
  ['confirm-present', { from: ['awaiting-physical-check'],
    state: 'installed', proof: 'physical-presence' }],
  ['record-disposal', { from: ['awaiting-physical-check'],
    state: 'disposed', proof: 'disposal-attestation' }],
])

// SQL literals come only from the static transition definitions above.
export const installationEventConstraint = [...transitions].map(([action, rule]) =>
  `(action = '${action}' AND state = '${rule.state}' AND proof_kind = '${rule.proof}')`).join(' OR ')

export const positiveInteger = value => Number.isSafeInteger(value) && value > 0

const hasFields = (value, fields) => value && typeof value === 'object' &&
  Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))

export function installationRequest(input) {
  if (!hasFields(input, ['operationId', 'enrollmentSequence', 'expectedRevision', 'action', 'proof'])) {
    fail(400, 'invalid-installation-event')
  }
  const { operationId, enrollmentSequence, expectedRevision, action, proof } = input
  const rule = transitions.get(action)
  if (!isOperationId(operationId) || !positiveInteger(enrollmentSequence) ||
      !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
      expectedRevision >= Number.MAX_SAFE_INTEGER || !rule ||
      !hasFields(proof, ['kind', 'reference']) || proof.kind !== rule.proof ||
      !isOperationId(proof.reference)) fail(400, 'invalid-installation-event')
  return { operationId, enrollmentSequence, expectedRevision, action, proofKind: proof.kind,
    proofReference: proof.reference, rule }
}

function transition(state, rule) {
  return rule?.from.includes(state) ? rule.state : undefined
}

export function nextInstallationState(state, rule) {
  return transition(state, rule) ?? fail(409, 'invalid-installation-transition')
}

export function restoreInstallationHistory(events, [organization, device, generation], binding, limit) {
  const operations = new Set()
  const proofs = new Set()
  const recent = []
  let state = 'installed'
  let revision = 0
  for (const row of events) {
    const rule = transitions.get(row.action)
    const next = transition(state, rule)
    if (row.organization_id !== organization || row.id !== device || row.generation !== generation ||
        row.binding !== binding.binding || row.enrollment_sequence !== binding.sequence ||
        row.revision !== revision + 1 || !next || row.state !== next || row.proof_kind !== rule.proof ||
        !isOperationId(row.operation_id) || operations.has(row.operation_id) ||
        !isOperationId(row.proof_reference) || proofs.has(row.proof_reference)) {
      fail(404, 'not-found')
    }
    operations.add(row.operation_id)
    proofs.add(row.proof_reference)
    revision = row.revision
    state = next
    recent.push(row)
    if (recent.length > limit) recent.shift()
  }
  return recent.reverse()
}
