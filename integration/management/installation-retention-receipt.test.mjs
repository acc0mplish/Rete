import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createInstallationLifecycle } from './registry/installation-lifecycle.mjs'

const organization = { id: 'synthetic-org', label: 'Synthetic' }
const device = { id: 'pc', site: 'a', name: 'PC', generation: 1, fingerprint: 'a'.repeat(64) }
const access = { organizationId: organization.id, allowedSites: new Set(['a']) }
const target = { deviceId: device.id, assetId: device.id, siteId: device.site, generation: device.generation }
const retained = { status: 409, code: 'installation-history-retained' }
const missing = { status: 404, code: 'not-found' }
const unavailable = { status: 503, code: 'unavailable' }
const table = 'installation_retention_receipt'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-installation-retention-'))
  const path = join(directory, 'registry.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return (run, devices = [device]) => {
    const registry = createRegistry({
      db: path, devices, organization, members: [], sites: [{ id: device.site, label: 'A' }, { id: 'b', label: 'B' }],
    })
    try {
      const db = new DatabaseSync(path)
      try {
        return run(createInstallationLifecycle(db, organization.id), db)
      } finally {
        db.close()
      }
    } finally {
      registry.close()
    }
  }
}

function request(journal, installation = target) {
  const { enrollment, revision } = journal.read(access, installation)
  return {
    action: 'delete-record', operationId: randomUUID(),
    enrollmentSequence: enrollment.sequence, expectedRevision: revision,
    proof: { kind: 'operator-attestation', reference: randomUUID() },
  }
}

const count = db => db.prepare(`SELECT count(*) AS count FROM ${table}`).get().count

test('committed refusal survives restart and retains hidden history across re-enrollment', t => {
  const open = fixture(t)
  const saved = open((journal, db) => {
    const before = journal.read(access, target)
    const input = request(journal)
    assert.throws(() => journal.record(access, target, input), retained)
    assert.equal(count(db), 1)
    assert.deepEqual(journal.read(access, target), before)
    assert.throws(() => db.exec(`DELETE FROM ${table}`), /immutable installation retention receipt/)
    return input
  })
  open((journal, db) => {
    assert.throws(() => journal.record(access, target, saved), retained)
    assert.throws(() => journal.record(access, target, {
      ...saved, proof: { ...saved.proof, reference: randomUUID() },
    }), { code: 'installation-replay-conflict' })
    assert.throws(() => journal.record(access, target, { ...saved, action: 'pause' }),
      { code: 'installation-replay-conflict' })
    assert.throws(() => journal.record(access, target, { ...saved, operationId: randomUUID() }),
      { code: 'installation-proof-reused' })
    assert.deepEqual(journal.readRetentionReceipt(access, target, saved.operationId), {
      action: 'delete-record', outcome: retained.code, operationId: saved.operationId,
      enrollmentSequence: saved.enrollmentSequence, expectedRevision: 0,
    })
    journal.record(access, target, { ...request(journal), action: 'pause' })
    assert.throws(() => journal.record(access, target, saved), { code: 'stale-installation-revision' })
    assert.equal(journal.readRetentionReceipt(access, target, saved.operationId).expectedRevision, 0)
    assert.equal(count(db), 1)
  })
  open(journal => assert.throws(() => journal.readRetentionReceipt(access, target, saved.operationId),
    missing), [])
  const replacement = { ...device, generation: 2, fingerprint: 'b'.repeat(64) }
  const next = { ...target, generation: 2 }
  open((journal, db) => {
    assert.throws(() => journal.readRetentionReceipt(access, target, saved.operationId), missing)
    assert.throws(() => journal.readRetentionReceipt(access, next, saved.operationId), missing)
    assert.throws(() => journal.record(access, next, saved), { code: 'stale-enrollment' })
    assert.equal(count(db), 1)
    assert.throws(() => journal.record(access, next, request(journal, next)), retained)
    assert.equal(count(db), 2)
  }, [replacement])
})

test('receipt creation and lookup require current scope and a valid request envelope', t => {
  fixture(t)((journal, db) => {
    const input = request(journal)
    const record = patch => journal.record(access, target, { ...input, ...patch })
    for (const scope of [undefined, { ...access, organizationId: 'other' },
      { ...access, allowedSites: new Set() }, { ...access, expiresAt: '2000-01-01T00:00:00.000Z' }]) {
      assert.throws(() => journal.record(scope, target, input), missing)
    }
    const invalid = { status: 400, code: 'invalid-installation-event' }
    assert.throws(() => record({ operationId: 'wrong' }), invalid)
    assert.throws(() => record({ proof: undefined }), invalid)
    assert.throws(() => record({ proof: { ...input.proof, kind: 'physical-presence' } }), invalid)
    assert.throws(() => record({ proof: { ...input.proof, reference: 'wrong' } }), invalid)
    assert.throws(() => record({ accountId: 'synthetic-account' }), invalid)
    assert.throws(() => record({ enrollmentSequence: input.enrollmentSequence + 1 }),
      { code: 'stale-enrollment' })
    assert.throws(() => record({ expectedRevision: 1 }), { code: 'stale-installation-revision' })
    assert.equal(count(db), 0)
    const pause = { ...request(journal), action: 'pause' }
    journal.record(access, target, pause)
    const current = request(journal)
    assert.throws(() => record({ ...current, operationId: pause.operationId }),
      { code: 'installation-replay-conflict' })
    assert.throws(() => record({ ...current, proof: pause.proof }), { code: 'installation-proof-reused' })
    assert.equal(count(db), 0)
    assert.throws(() => record(current), retained)
    assert.throws(() => journal.readRetentionReceipt({ ...access, allowedSites: new Set() },
      target, current.operationId), missing)
  })
})

test('ignored writes and trigger side effects roll back before refusal can be returned', t => {
  fixture(t)((journal, db) => {
    const input = request(journal)
    const before = journal.read(access, target)
    const record = () => journal.record(access, target, input)
    db.exec('CREATE TABLE side_effect (id INTEGER)')
    for (const body of [
      'BEFORE INSERT ON installation_retention_receipt BEGIN SELECT RAISE(IGNORE); END',
      'AFTER INSERT ON installation_retention_receipt BEGIN INSERT INTO side_effect VALUES (1); END',
      "BEFORE INSERT ON installation_retention_receipt BEGIN SELECT RAISE(ROLLBACK, 'fixture'); END",
    ]) {
      db.exec(`CREATE TRIGGER failed_receipt ${body}`)
      assert.throws(record, unavailable)
      assert.equal(db.isTransaction, false)
      assert.equal(count(db), 0)
      assert.equal(db.prepare('SELECT count(*) AS count FROM side_effect').get().count, 0)
      assert.throws(() => journal.readRetentionReceipt(access, target, input.operationId), missing)
      assert.deepEqual(journal.read(access, target), before)
      db.exec('DROP TRIGGER failed_receipt')
    }
    assert.throws(record, retained)
    assert.equal(count(db), 1)
  })
})

test('metadata damage fails closed after restart even with a well-formed UUID', t => {
  const open = fixture(t)
  const input = open((journal, db) => {
    const deletion = request(journal)
    assert.throws(() => journal.record(access, target, deletion), retained)
    db.exec('DROP TRIGGER installation_retention_no_update')
    db.prepare(`UPDATE ${table} SET proof_reference = ?`).run(randomUUID())
    return deletion
  })
  open((journal, db) => {
    assert.throws(() => journal.record(access, target, input), unavailable)
    assert.throws(() => journal.record(access, target, request(journal)), unavailable)
    assert.throws(() => journal.readRetentionReceipt(access, target, input.operationId), unavailable)
    assert.equal(count(db), 1)
  })
})

test('untrusted request fields cannot poison retention history', t => {
  const open = fixture(t)
  const saved = open((journal, db) => {
    const invalid = { status: 400, code: 'invalid-installation-event' }
    for (const field of ['reference', 'kind', 'action', 'operationId', 'expectedRevision',
      'enrollmentSequence', 'proof']) {
      const input = request(journal)
      const owner = Object.hasOwn(input, field) ? input : input.proof
      const first = owner[field]
      let reads = 0
      Object.defineProperty(owner, field, { get: () => reads++ ? 'x'.repeat(36) : first })
      assert.throws(() => journal.record(access, target, input), invalid)
      assert.equal(reads, 0)
    }
    const input = request(journal)
    for (const value of [new Proxy(input, {}), { ...input, proof: new Proxy(input.proof, {}) },
      { ...input, proof: { ...input.proof, reference: 'x'.repeat(36) } }]) {
      assert.throws(() => journal.record(access, target, value), invalid)
    }
    assert.equal(count(db), 0)
    assert.throws(() => journal.record(access, target, input), retained)
    return input
  })
  open((journal, db) => {
    assert.throws(() => journal.record(access, target, saved), retained)
    assert.equal(count(db), 1)
    journal.record(access, target, { ...request(journal), action: 'pause' })
    assert.equal(journal.read(access, target).revision, 1)
  })
})

test('a revision-zero refusal stays private across a move and recommission', t => {
  const open = fixture(t)
  const saved = open(journal => {
    const input = request(journal)
    assert.throws(() => journal.record(access, target, input), retained)
    return input
  })
  const moved = { ...target, siteId: 'b' }
  const grant = { ...access, allowedSites: new Set(['b']) }
  open(journal => {
    const enrollmentSequence = journal.read(grant, moved).enrollment.sequence
    assert.notEqual(enrollmentSequence, saved.enrollmentSequence)
    assert.throws(() => journal.readRetentionReceipt(grant, moved, saved.operationId), missing)
    assert.throws(() => journal.record(access, moved, saved), missing)
    assert.throws(() => journal.record(grant, moved, saved), { code: 'stale-enrollment' })
    const pause = { ...saved, enrollmentSequence, action: 'pause' }
    assert.throws(() => journal.record(grant, moved, pause), { code: 'installation-replay-conflict' })
    pause.operationId = randomUUID()
    assert.throws(() => journal.record(grant, moved, pause), { code: 'installation-proof-reused' })
    pause.proof = { ...saved.proof, reference: randomUUID() }
    assert.equal(journal.record(grant, moved, pause).state, 'paused')
    assert.throws(() => journal.readRetentionReceipt(grant, moved, saved.operationId), missing)
  }, [{ ...device, site: 'b' }])
  open(() => {}, [])
  open(journal => {
    const next = { ...target, generation: 2 }
    assert.throws(() => journal.readRetentionReceipt(access, next, saved.operationId), missing)
    assert.throws(() => journal.record(access, next, saved), { code: 'stale-enrollment' })
    assert.equal(journal.record(access, next, { ...request(journal, next), action: 'pause' }).state, 'paused')
  }, [{ ...device, generation: 2, fingerprint: 'c'.repeat(64) }])
})

test('substituting a binding on the same enrollment is damage', t => {
  fixture(t)((journal, db) => {
    const input = request(journal)
    assert.throws(() => journal.record(access, target, input), retained)
    db.exec('DROP TRIGGER installation_retention_no_update')
    db.prepare(`UPDATE ${table} SET binding = ?`).run(randomUUID())
    assert.throws(() => journal.readRetentionReceipt(access, target, input.operationId), unavailable)
    assert.throws(() => journal.record(access, target, request(journal)), unavailable)
  })
})
