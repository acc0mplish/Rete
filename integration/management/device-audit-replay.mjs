import { types } from 'node:util'
import { initialAuditHead, validateAuditCheckpoint } from './registry/device-audit-checkpoint.mjs'
import { validateDeviceAuditRecord } from './registry/device-audit-record.mjs'
import { isDeviceId } from './registry/validation.mjs'

function readFields(value, fields) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).length !== fields.length) {
    throw new TypeError('Invalid audit replay input')
  }
  return Object.fromEntries(fields.map(field => {
    const descriptor = Object.getOwnPropertyDescriptor(value, field)
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError('Invalid audit replay input')
    }
    return [field, descriptor.value]
  }))
}

function readScope(value) {
  const scope = readFields(value, ['organization', 'id', 'generation'])
  if (typeof scope.organization !== 'string' || scope.organization.length === 0 ||
      !isDeviceId(scope.id) || !Number.isSafeInteger(scope.generation) || scope.generation < 1) {
    throw new TypeError('Invalid audit replay scope')
  }
  return Object.freeze(scope)
}

function snapshotRecords(source) {
  if (types.isProxy(source) || !Array.isArray(source) ||
      Reflect.ownKeys(source).length !== source.length + 1) {
    throw new TypeError('Invalid approved audit sequence')
  }
  const records = []
  let head = initialAuditHead
  for (let index = 0; index < source.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(source, index)
    if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) {
      throw new TypeError('Invalid approved audit sequence')
    }
    const value = entry.value
    if (types.isProxy(value) || types.isProxy(Object.getOwnPropertyDescriptor(value ?? {}, 'summary')?.value)) {
      throw new TypeError('Invalid approved audit record')
    }
    const record = validateDeviceAuditRecord(value)
    if (record.previous !== head) throw new TypeError('Invalid approved audit chain')
    const summary = record.summary === null ? null : Object.freeze([record.summary[0], record.summary[1]])
    records.push(Object.freeze({ ...record, summary }))
    head = record.hash
  }
  return Object.freeze(records)
}

function headAt(records, next) {
  return next === 1 ? initialAuditHead : records[next - 2]?.hash
}

function confirmResponse(response, records, first, count) {
  const { accepted, duplicate, next, head } = readFields(response, ['accepted', 'duplicate', 'next', 'head'])
  if (!Number.isSafeInteger(accepted) || accepted < 0 ||
      !Number.isSafeInteger(duplicate) || duplicate < 0 || accepted + duplicate !== count ||
      !Number.isSafeInteger(next) || next < first + count || next > records.length + 1 ||
      (accepted > 0 && next !== first + count) || head !== headAt(records, next)) {
    throw new TypeError('Invalid device audit ACK')
  }
  return { next, head }
}

// The caller supplies a complete approved synthetic chain and a scope-bound POST adapter.
// A checkpoint is trusted caller state and can be persisted and supplied again on restart.
export function createDeviceAuditReplay({ scope: suppliedScope, approvedRecords, transport, checkpoint } = {}) {
  let scope
  let records
  let confirmed
  try {
    scope = readScope(suppliedScope)
    records = snapshotRecords(approvedRecords)
    if (typeof transport !== 'function') throw new TypeError('Missing audit replay transport')
    if (checkpoint === undefined) {
      confirmed = Object.freeze({ scope, next: 1, head: initialAuditHead })
    } else {
      const { scope: savedScope, next, head } = readFields(checkpoint, ['scope', 'next', 'head'])
      const saved = readScope(savedScope)
      validateAuditCheckpoint({ next, head })
      if (saved.organization !== scope.organization || saved.id !== scope.id ||
          saved.generation !== scope.generation || head !== headAt(records, next)) {
        throw new TypeError('Checkpoint does not match approved audit chain and scope')
      }
      confirmed = Object.freeze({ scope, next, head })
    }
  } catch (cause) {
    throw Object.assign(new Error('Local audit replay input failed', { cause }), { code: 'local-audit-failure' })
  }

  let inFlight
  async function sendBatch() {
    const first = confirmed.next
    if (first > records.length) return { status: 'complete', checkpoint: confirmed }

    const batch = Object.freeze(records.slice(first - 1, first - 1 + 32))
    const body = Object.freeze({ id: scope.id, generation: scope.generation, first, records: batch })
    try {
      const response = await transport(scope, body)
      const tip = confirmResponse(response, records, first, batch.length)
      confirmed = Object.freeze({ scope, ...tip })
    } catch {
      return { status: 'central-delay', checkpoint: confirmed }
    }
    return { status: confirmed.next > records.length ? 'complete' : 'pending', checkpoint: confirmed }
  }

  return {
    get checkpoint() { return confirmed },
    step() {
      inFlight ??= Promise.resolve().then(sendBatch).finally(() => { inFlight = undefined })
      return inFlight
    },
  }
}
