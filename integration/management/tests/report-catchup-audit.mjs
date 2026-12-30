// Deterministic per-device audit hash chains for catch-up replay.
import { makeAuditRecord } from '../registry/device-audit-fixture.mjs'

export const zeroAuditHead = '0'.repeat(64)
const auditStart = 1_700_000_000

export function buildAuditChain(rounds, start = auditStart) {
  let previous = zeroAuditHead
  const records = []
  for (let index = 0; index < rounds; index++) {
    const record = makeAuditRecord(previous, { timestamp: start + index * 60 })
    records.push(record)
    previous = record.hash
  }
  return records
}

export function createAuditQueues(devices, rounds) {
  return devices.map((device, index) => ({
    id: device.id,
    generation: device.generation,
    fingerprint: device.fingerprint,
    records: buildAuditChain(rounds, auditStart + index),
    accepted: 0,
    next: 1,
    head: zeroAuditHead,
    lastBatch: null,
  }))
}

export function planAuditBatches(queues, maxBatch = 10) {
  const plan = []
  for (const queue of queues) {
    for (let offset = 0; offset < queue.records.length; offset += maxBatch) {
      plan.push({
        queue,
        first: offset + 1,
        records: queue.records.slice(offset, offset + maxBatch),
      })
    }
  }
  return plan
}

function auditBody(batch) {
  return {
    id: batch.queue.id,
    generation: batch.queue.generation,
    first: batch.first,
    records: batch.records,
  }
}

export function submitAuditBatch(registry, batch) {
  const result = registry.deviceAudit(batch.queue.fingerprint, auditBody(batch))
  const lastHash = batch.records.at(-1).hash
  if (result.accepted !== batch.records.length || result.duplicate !== 0 ||
      result.next !== batch.first + batch.records.length || result.head !== lastHash) {
    throw new Error('audit replay result mismatch')
  }
  const { queue } = batch
  queue.accepted += result.accepted
  queue.next = result.next
  queue.head = result.head
  queue.lastBatch = batch
  return result
}

export function verifyAuditDuplicate(registry, queue) {
  if (!queue.lastBatch) throw new Error('audit queue has no replayed batch')
  const result = registry.deviceAudit(queue.fingerprint, auditBody(queue.lastBatch))
  if (result.accepted !== 0 || result.duplicate !== queue.lastBatch.records.length ||
      result.next !== queue.next || result.head !== queue.head) {
    throw new Error('audit duplicate replay changed state')
  }
  return result
}

export function auditProgress(queues) {
  let expected = 0
  let verified = 0
  let pending = 0
  for (const queue of queues) {
    expected += queue.records.length
    verified += queue.accepted
    pending += queue.records.length - queue.accepted
  }
  return { expected, verified, pending }
}

export function verifyAuditFinal(queues) {
  for (const queue of queues) {
    if (queue.accepted !== queue.records.length ||
        queue.next !== queue.records.length + 1 ||
        queue.head !== queue.records.at(-1)?.hash) {
      throw new Error(`audit checkpoint mismatch: ${queue.id}`)
    }
  }
  return auditProgress(queues)
}

export function auditGapBatch(queue) {
  const [, second] = buildAuditChain(2, auditStart + 10_000_000)
  return { id: queue.id, generation: queue.generation, first: 2, records: [second] }
}

export function auditConflictBatch(queue) {
  const record = makeAuditRecord(zeroAuditHead, { timestamp: auditStart + 999_999 })
  return { id: queue.id, generation: queue.generation, first: 1, records: [record] }
}
