import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createInstallationLifecycle } from './registry/installation-lifecycle.mjs'

const device = { id: 'synthetic-pc', site: 'a', name: 'Synthetic PC', generation: 1, fingerprint: 'a'.repeat(64) }
const scope = { organizationId: 'synthetic-org', allowedSites: new Set(['a']) }
const target = { assetId: device.id, deviceId: device.id, siteId: device.site, generation: device.generation }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const missing = { status: 404, code: 'not-found' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-installation-events-'))
  const path = join(directory, 'registry.sqlite')
  const registry = createRegistry({
    db: path, organization: { id: scope.organizationId, label: 'Synthetic' },
    devices: [device], sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
    plannedAssets: [{ id: 'planned-pc', site: 'a', name: 'Planned PC' }], members: [admin],
  })
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { registry, db, journal: createInstallationLifecycle(db, scope.organizationId) }
}

function request(review, action, kind = 'operator-attestation') {
  return {
    operationId: randomUUID(), enrollmentSequence: review.enrollment.sequence,
    expectedRevision: review.revision, action, proof: { kind, reference: randomUUID() },
  }
}

test('explicit state and proof control report admission and recovery', t => {
  const { registry, db, journal } = fixture(t)
  const read = () => journal.read(scope, target)
  const record = (action, kind) => journal.record(scope, target, request(read(), action, kind))
  const report = sequence => registry.report(device.fingerprint, {
    id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0',
  })
  const snapshot = () => ({
    lifecycle: read(),
    assignment: db.prepare('SELECT * FROM assignment WHERE id = ?').get(device.id),
    receipts: db.prepare('SELECT * FROM first_receipt ORDER BY binding').all(),
    reports: db.prepare('SELECT * FROM report_history ORDER BY binding, sequence').all(),
  })
  const assertDenied = sequence => {
    const before = snapshot()
    assert.throws(() => report(sequence), { status: 403, code: 'forbidden' })
    assert.deepEqual(snapshot(), before)
  }
  assert.equal(read().state, 'installed')
  assert.equal(read().enrollment.status, 'registered')
  assert.deepEqual(report(1), { accepted: true })
  assert.equal(record('pause').state, 'paused')
  assertDenied(2)
  assert.equal(record('mark-lost').state, 'lost')
  assert.throws(() => record('confirm-present', 'physical-presence'), { code: 'invalid-installation-transition' })
  assertDenied(2)
  assertDenied(1)

  assert.equal(record('request-physical-check').state, 'awaiting-physical-check')
  assertDenied(2)
  assert.throws(() => record('confirm-present'), { code: 'invalid-installation-event' })
  const confirmation = record('confirm-present', 'physical-presence')
  assert.equal(confirmation.state, 'installed')
  assert.deepEqual(read().events[0], confirmation)
  const recovered = read()
  assert.deepEqual(report(2), { accepted: true })
  assert.throws(() => report(1), { status: 409 })
  assert.deepEqual(read(), recovered)
  record('mark-lost')
  record('request-physical-check')
  assert.equal(record('record-disposal', 'disposal-attestation').state, 'disposed')
  assertDenied(3)
  assert.throws(() => record('request-physical-check'), { code: 'invalid-installation-transition' })
  assert.equal(registry.detail(admin, device.id).device.id, device.id)
})

test('a first confirmation cannot establish presence or become a trusted replay', t => {
  const { journal, db } = fixture(t)
  const event = request(journal.read(scope, target), 'confirm-present', 'physical-presence')
  const record = () => journal.record(scope, target, event)
  assert.throws(record, { code: 'invalid-installation-transition' })
  db.prepare(`
    INSERT INTO installation_lifecycle_event
    SELECT ?, id, generation, binding, ?, 1, ?, 'confirm-present', 'installed', 'physical-presence', ?
    FROM assignment WHERE id = ?
  `).run(scope.organizationId, event.enrollmentSequence, event.operationId, event.proof.reference, device.id)
  assert.throws(() => journal.read(scope, target), missing)
  assert.throws(record, missing)
})

test('valid recovery cycles allow exact replay beyond the history window', t => {
  const { journal } = fixture(t)
  const read = () => journal.read(scope, target)
  const first = request(read(), 'pause')
  const saved = journal.record(scope, target, first)
  for (let cycle = 0; cycle < 7; cycle++) {
    if (cycle) journal.record(scope, target, request(read(), 'pause'))
    journal.record(scope, target, request(read(), 'request-physical-check'))
    journal.record(scope, target, request(read(), 'confirm-present', 'physical-presence'))
  }
  const view = read()
  assert.equal(view.state, 'installed')
  assert.equal(view.events.at(-1).revision, 2)
  assert.deepEqual(journal.record(scope, target, first), saved)
  assert.deepEqual(read(), view)
})

test('scope and all inventory links are required before returning history or replay', t => {
  const { journal, db } = fixture(t)
  const event = request(journal.read(scope, target), 'pause')
  journal.record(scope, target, event)
  for (const [access, candidate] of [
    [{ ...scope, organizationId: 'other-org' }, target],
    [{ ...scope, allowedSites: new Set(['b']) }, target],
    [scope, { ...target, siteId: 'b' }],
    [scope, { ...target, assetId: 'planned-pc' }],
    [scope, { ...target, assetId: 'planned-pc', deviceId: 'planned-pc' }],
    [scope, { ...target, generation: 2 }],
  ]) {
    assert.throws(() => journal.read(access, candidate), missing)
    assert.throws(() => journal.record(access, candidate, event), missing)
  }
  const { binding } = db.prepare('SELECT binding FROM assignment').get()
  for (const [breakLink, restoreLink] of [
    ['UPDATE assignment SET generation = 2', 'UPDATE assignment SET generation = 1'],
    ['UPDATE assignment SET binding = lower(hex(randomblob(18)))', 'UPDATE assignment SET binding = ?'],
    ["UPDATE enrollment_event SET site = 'b'", "UPDATE enrollment_event SET site = 'a'"],
    ['UPDATE installation SET active = 0', 'UPDATE installation SET active = 1'],
  ]) {
    db.exec(breakLink)
    try {
      assert.throws(() => journal.read(scope, target), missing)
      assert.throws(() => journal.record(scope, target, event), missing)
    } finally {
      if (restoreLink.endsWith('?')) db.prepare(restoreLink).run(binding)
      else db.exec(restoreLink)
    }
  }
  assert.equal(journal.read(scope, target).state, 'paused')
})

test('failed journal write leaves the revision available for an identical retry', t => {
  const { journal, db } = fixture(t)
  const event = request(journal.read(scope, target), 'pause')
  db.exec(`
    CREATE TRIGGER ignore_synthetic_lifecycle BEFORE INSERT ON installation_lifecycle_event
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => journal.record(scope, target, event), { code: 'unavailable' })
  assert.equal(journal.read(scope, target).revision, 0)
  db.exec('DROP TRIGGER ignore_synthetic_lifecycle')
  assert.equal(journal.record(scope, target, event).revision, 1)
  assert.throws(() => db.exec("UPDATE installation_lifecycle_event SET state = 'disposed'"), /immutable/)
  assert.throws(() => db.exec('DELETE FROM installation_lifecycle_event'), /immutable/)
})
