// Local catch-up work ledger. It rejects duplicate tasks, sequence gaps,
// generation/binding mismatches, and body hash mismatches before replay.
import { createHash } from 'node:crypto'

export function reportDigest(body) {
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

export function makeReportBody(device, sequence) {
  return {
    id: device.id,
    generation: device.generation,
    sequence,
    os: 'linux',
    version: '1.0.0',
  }
}

function reject(code) {
  const error = new Error(code)
  error.code = code
  return error
}

function makeItem(kind, device, sequence) {
  const body = makeReportBody(device, sequence)
  return {
    kind,
    id: device.id,
    generation: device.generation,
    sequence,
    fingerprint: device.fingerprint,
    body,
    digest: reportDigest(body),
    taskId: `${kind}:${device.id}:${device.generation}:${sequence}`,
  }
}

export function createLedger(devices, rounds) {
  const queues = devices.map(device => ({
    device,
    items: Array.from({ length: rounds }, (_, index) => makeItem('backlog', device, index + 1)),
    offset: 0,
  }))
  const backlog = []
  for (const queue of queues) {
    for (const item of queue.items) backlog.push({ queue, item })
  }
  return {
    queues,
    queueById: new Map(queues.map(queue => [queue.device.id, queue])),
    backlog,
    backlogTotal: backlog.length,
    backlogAccepted: 0,
    normalGenerated: 0,
    normalAccepted: 0,
    replays: 0,
    devices: new Map(devices.map(device => [device.id, device])),
    generations: new Map(devices.map(device => [device.id, device.generation])),
    next: new Map(devices.map(device => [device.id, 1])),
    seen: new Set(),
    receipts: new Map(),
  }
}

export function checkReportItem(ledger, item) {
  const device = ledger.devices.get(item.id)
  if (!device) throw reject('unknown-device')
  if (ledger.seen.has(item.taskId)) throw reject('duplicate-task')
  if (item.generation !== ledger.generations.get(item.id)) throw reject('generation-mismatch')
  if (item.fingerprint !== device.fingerprint) throw reject('binding-mismatch')
  const expectedBody = makeReportBody(device, item.sequence)
  if (item.digest !== reportDigest(item.body) ||
      item.digest !== reportDigest(expectedBody)) throw reject('hash-mismatch')
  const expectedSequence = ledger.next.get(item.id)
  if (item.sequence !== expectedSequence) {
    throw reject(item.sequence < expectedSequence ? 'duplicate-sequence' : 'sequence-gap')
  }
  return device
}

export function replayReport(ledger, item, registry, queue = null) {
  checkReportItem(ledger, item)
  if (item.kind === 'backlog') {
    if (!queue || queue.items[queue.offset] !== item) throw reject('queue-mismatch')
  }
  ledger.replays++
  const result = registry.report(item.fingerprint, item.body)
  if (!result || result.accepted !== true) throw new Error('report replay not accepted')
  const receipt = Object.freeze({
    taskId: item.taskId,
    id: item.id,
    generation: item.generation,
    sequence: item.sequence,
    digest: item.digest,
    kind: item.kind,
  })
  ledger.seen.add(item.taskId)
  ledger.next.set(item.id, item.sequence + 1)
  ledger.receipts.set(item.taskId, receipt)
  if (item.kind === 'backlog') {
    ledger.backlogAccepted++
    queue.offset++
  } else {
    ledger.normalAccepted++
  }
  return receipt
}

export function createNormalItem(ledger, device) {
  const queue = ledger.queueById.get(device.id)
  if (!queue || queue.offset !== queue.items.length) throw reject('backlog-pending')
  const sequence = ledger.next.get(device.id)
  ledger.normalGenerated++
  return makeItem('normal', device, sequence)
}

export function pendingWork(ledger) {
  const backlog = ledger.backlogTotal - ledger.backlogAccepted
  const normal = ledger.normalGenerated - ledger.normalAccepted
  return { backlog, normal, total: backlog + normal }
}

export function verifiedReceiptCount(ledger) {
  return ledger.receipts.size
}
