import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { stdin } from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { createAuditLifecycle } from '../audit-lifecycle.mjs'
import { assignGroup, auditConfig, pc } from '../audit-operator-test-helpers.mjs'
import { createDeviceAuditReplay } from '../device-audit-replay.mjs'
import { prepareDeviceAuditRead } from '../registry/device-audit-read.mjs'
import { createRegistry } from '../registry.mjs'
import { admin } from './relay-alerts-fixture.mjs'

const scope = { organization: auditConfig.organization.id, id: pc.id, generation: pc.generation }
const initial = { next: 1, head: '0'.repeat(64) }
const login = '1'.repeat(32)
const samples = [
  [0, 'core.link', 255, null],
  [8, 'files.manager', 255, [42, 2]],
  [3, 'policy.org', 255, null],
  [2, 'terminal', 4, null],
  [1, 'core.link', 255, null],
]

export async function verifyClientAuditReplay(records) {
  assert.equal(records.length, 35)
  for (const [index, record] of records.entries()) {
    const { timestamp, event, module, reason, summary } = record
    assert.equal(timestamp, 1_700_000_000 + index)
    assert.deepEqual([event, module, reason, summary], samples[index % samples.length])
  }
  const tip = next => ({ next, head: records[next - 2].hash })
  const dir = mkdtempSync(join(tmpdir(), 'rete-client-audit-'))
  const db = join(dir, 'registry.sqlite')
  let registry, collector, ledger
  try {
    const from = Date.now()
    registry = createRegistry({ ...auditConfig, db, syntheticDeviceAudits: true })
    collector = new DatabaseSync(db)
    ledger = new DatabaseSync(':memory:')
    const lifecycle = createAuditLifecycle(ledger, collector)
    const read = prepareDeviceAuditRead(collector)
    assignGroup(registry, pc, 'Synthetic group')

    const submit = (first, batch) => registry.deviceAudit(pc.fingerprint, {
      id: scope.id, generation: scope.generation, first, records: batch,
    })
    const assertRows = count => {
      const { next, head, rows } = read(scope)
      assert.deepEqual({ next, head }, count === 0 ? initial : tip(count + 1))
      assert.deepEqual(rows.map(row => row.sequence), records.slice(0, count).map((_, i) => i + 1))
      assert.deepEqual(rows.map(row => JSON.parse(row.record)), records.slice(0, count))
      return rows
    }

    assert.throws(() => submit(2, records.slice(1, 2)), { status: 409, code: 'audit-gap' })
    let calls = 0
    const requests = []
    const acks = []
    async function transport(key, body) {
      await new Promise(resolve => setImmediate(resolve))
      requests.push([key, body.first, body.records])
      calls++
      if (calls === 1) throw new Error('Synthetic disconnect before delivery')
      const batch = calls === 2 ? body.records.slice(0, 2) : body.records
      const ack = submit(body.first, batch)
      acks.push(ack)
      return ack
    }

    const replay = createDeviceAuditReplay({ scope, approvedRecords: records, transport })
    const before = { scope, ...initial }
    const localFailure = { ...before, next: 2 }
    assert.throws(() => createDeviceAuditReplay({
      scope, approvedRecords: records, transport, checkpoint: localFailure,
    }), { code: 'local-audit-failure' })
    assert.equal(calls, 0)
    assert.deepEqual(await replay.step(), { status: 'central-delay', checkpoint: before })
    assertRows(0)
    assert.deepEqual(await replay.step(), { status: 'central-delay', checkpoint: before })
    assertRows(2)
    assert.deepEqual(lifecycle.record(scope), tip(3))
    assert.deepEqual(lifecycle.verify(scope), { checkpoint: tip(3), anchor: initial, expired: 0 })

    const resumed = createDeviceAuditReplay({
      scope, approvedRecords: records, transport, checkpoint: replay.checkpoint,
    })
    assert.deepEqual(await resumed.step(), { status: 'pending', checkpoint: { scope, ...tip(33) } })
    assertRows(32)
    const complete = { status: 'complete', checkpoint: { scope, ...tip(36) } }
    assert.deepEqual(await resumed.step(), complete)
    assert.deepEqual(await resumed.step(), complete)
    assert.deepEqual(requests, [
      ...Array.from({ length: 3 }, () => [scope, 1, records.slice(0, 32)]),
      [scope, 33, records.slice(32)],
    ])
    assert.deepEqual(acks, [
      { accepted: 2, duplicate: 0, ...tip(3) },
      { accepted: 30, duplicate: 2, ...tip(33) },
      { accepted: 3, duplicate: 0, ...tip(36) },
    ])
    assert.deepEqual(submit(33, records.slice(32)), { accepted: 0, duplicate: 3, ...tip(36) })
    assert.throws(() => lifecycle.verify(scope), { status: 409 })
    assert.deepEqual(lifecycle.record(scope), tip(36))
    assert.deepEqual(lifecycle.verify(scope), { checkpoint: tip(36), anchor: initial, expired: 0 })

    const stored = assertRows(records.length)
    const expected = records.map(({ timestamp, event, module, reason }, index) => ({
      source: 'device', sequence: index + 1, receivedAt: stored[index].receivedAt,
      timestamp, event, module, reason,
    }))
    const preview = registry.auditQueries.preview(admin, login, {
      id: scope.id, generation: scope.generation, from, until: Date.now() + 1,
    })
    assert.deepEqual(preview.rows, expected)
    assert.deepEqual(registry.auditQueries.export(admin, login, preview.previewId), {
      version: 1, rows: expected,
    })
  } finally {
    ledger?.close()
    collector?.close()
    registry?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  stdin.setEncoding('utf8')
  let input = ''
  for await (const chunk of stdin) {
    input += chunk
    assert.ok(input.length <= 32_768, 'Synthetic sample exceeds input limit')
  }
  await verifyClientAuditReplay(JSON.parse(input))
  console.log('Verified 35 synthetic audit records')
}
