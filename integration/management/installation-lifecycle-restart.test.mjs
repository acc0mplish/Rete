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
const device = { id: 'pc1', site: 'a', name: 'Synthetic PC', generation: 1, fingerprint: 'a'.repeat(64) }
const scope = { organizationId: organization.id, allowedSites: new Set(['a']) }
const target = { assetId: device.id, deviceId: device.id, siteId: device.site, generation: device.generation }
const missing = { status: 404, code: 'not-found' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-installation-restart-'))
  const path = join(directory, 'registry.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return (devices, run) => {
    const registry = createRegistry({
      db: path, organization, devices,
      sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }], members: [],
    })
    try {
      const db = new DatabaseSync(path)
      try {
        return run(createInstallationLifecycle(db, organization.id), registry, db)
      } finally {
        db.close()
      }
    } finally {
      registry.close()
    }
  }
}

function request(enrollmentSequence, expectedRevision, action) {
  return {
    operationId: randomUUID(), enrollmentSequence, expectedRevision, action,
    proof: { kind: 'operator-attestation', reference: randomUUID() },
  }
}

test('exact replay survives restart, while conflicting, reversed and reused proofs fail', t => {
  const open = fixture(t)
  const original = open([device], journal => {
    const sequence = journal.read(scope, target).enrollment.sequence
    const lost = request(sequence, 0, 'mark-lost')
    const pending = request(sequence, 1, 'request-physical-check')
    assert.throws(() => journal.record(scope, target, pending), { code: 'stale-installation-revision' })
    const lostResult = journal.record(scope, target, lost)
    assert.throws(() => journal.record(scope, target, { ...pending, proof: lost.proof }),
      { code: 'installation-proof-reused' })
    journal.record(scope, target, pending)
    return { lost, lostResult, pending, view: journal.read(scope, target) }
  })
  open([device], journal => {
    assert.deepEqual(journal.read(scope, target), original.view)
    assert.deepEqual(journal.record(scope, target, original.lost), original.lostResult)
    assert.deepEqual(journal.record(scope, target, original.pending), original.view.events[0])
    assert.throws(() => journal.record(scope, target, { ...original.lost, action: 'pause' }),
      { code: 'installation-replay-conflict' })
    assert.throws(() => journal.record(scope, target, { ...original.lost, operationId: randomUUID() }),
      { code: 'stale-installation-revision' })
    assert.deepEqual(journal.read(scope, target), original.view)
  })
})

test('retirement hides prior generation and real re-enrollment requires a new proof', t => {
  const open = fixture(t)
  const lost = open([device], journal => {
    const event = request(journal.read(scope, target).enrollment.sequence, 0, 'mark-lost')
    journal.record(scope, target, event)
    return event
  })
  open([], journal => {
    assert.throws(() => journal.read(scope, target), missing)
    assert.throws(() => journal.record(scope, target, lost), missing)
  })
  const replacement = { ...device, generation: 2, fingerprint: 'b'.repeat(64) }
  const next = { ...target, generation: replacement.generation }
  const baseline = open([replacement], (journal, registry) => {
    const view = journal.read(scope, next)
    assert.equal(view.enrollment.status, 're-enrolled')
    assert.equal(view.enrollment.kind, 'reactivated')
    assert.equal(view.state, 'installed')
    assert.equal(view.revision, 0)
    assert.deepEqual(view.events, [])
    assert.throws(() => journal.read(scope, target), missing)
    assert.throws(() => journal.record(scope, target, lost), missing)
    assert.throws(() => journal.record(scope, next, lost), { code: 'stale-enrollment' })
    assert.throws(() => registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence: 1, os: 'linux', version: '1.0.0',
    }), { status: 403 })
    return view
  })
  const replacementEvent = open([replacement], journal => {
    assert.deepEqual(journal.read(scope, next), baseline)
    return journal.record(scope, next, request(baseline.enrollment.sequence, 0, 'pause'))
  })
  open([replacement], journal => {
    assert.deepEqual(journal.read(scope, next).events, [replacementEvent])
    assert.throws(() => journal.read(scope, target), missing)
  })
})

test('a site move closes the prior journal without silently restoring the installation', t => {
  const open = fixture(t)
  const lost = open([device], journal => {
    const event = request(journal.read(scope, target).enrollment.sequence, 0, 'mark-lost')
    journal.record(scope, target, event)
    return event
  })
  open([{ ...device, site: 'b' }], journal => {
    const newScope = { ...scope, allowedSites: new Set(['b']) }
    const moved = { ...target, siteId: 'b' }
    assert.throws(() => journal.read(scope, target), missing)
    assert.throws(() => journal.read(newScope, moved), missing)
    assert.throws(() => journal.record(newScope, moved, lost), missing)
  })
  open([device], journal => assert.throws(() => journal.read(scope, target), missing))
})

for (const [name, damage, revisionToChange = 1] of [
  ['confirmation as first event', "action='confirm-present', state='installed', proof_kind='physical-presence'"],
  ['pause after loss', "action='pause', state='paused'", 2],
  ['revision gap', 'revision=30', 22],
  ['wrong enrollment epoch', 'enrollment_sequence=enrollment_sequence+1'],
  ['wrong generation', 'generation=2', 22],
  ['wrong binding', 'binding=lower(hex(randomblob(18)))'],
  ['invalid operation identity', 'operation_id=lower(hex(randomblob(18)))'],
  ['invalid proof reference', 'proof_reference=lower(hex(randomblob(18)))'],
  ['wrong proof kind', "proof_kind='physical-presence'"],
  ['wrong resulting state', "state='installed'"],
]) {
  test(`restart denies read, replay and append after history damage: ${name}`, t => {
    const open = fixture(t)
    const last = open([device], (journal, registry, db) => {
      const sequence = journal.read(scope, target).enrollment.sequence
      let event
      for (let revision = 0; revision < 22; revision++) {
        event = request(sequence, revision, revision % 2 ? 'request-physical-check' : 'mark-lost')
        journal.record(scope, target, event)
      }
      const view = journal.read(scope, target)
      assert.equal(view.events.length, 20)
      assert.equal(view.events[0].revision, 22)
      assert.equal(view.events.at(-1).revision, 3)
      db.exec(`
        DROP TRIGGER installation_lifecycle_no_update;
        PRAGMA ignore_check_constraints = ON;
        UPDATE installation_lifecycle_event SET ${damage} WHERE revision=${revisionToChange};
      `)
      return event
    })
    open([device], journal => {
      assert.throws(() => journal.read(scope, target), missing)
      assert.throws(() => journal.record(scope, target, last), missing)
      const next = request(last.enrollmentSequence, 22, 'mark-lost')
      assert.throws(() => journal.record(scope, target, next), missing)
    })
  })
}

test('restart rejects confirmation after terminal disposal even with matching proof kind', t => {
  const open = fixture(t)
  const confirmation = open([device], (journal, registry, db) => {
    const sequence = journal.read(scope, target).enrollment.sequence
    journal.record(scope, target, request(sequence, 0, 'pause'))
    journal.record(scope, target, request(sequence, 1, 'request-physical-check'))
    const disposal = request(sequence, 2, 'record-disposal')
    disposal.proof.kind = 'disposal-attestation'
    journal.record(scope, target, disposal)
    const event = request(sequence, 3, 'confirm-present')
    event.proof.kind = 'physical-presence'
    db.prepare(`
      INSERT INTO installation_lifecycle_event
      SELECT organization_id, id, generation, binding, enrollment_sequence, 4,
        ?, 'confirm-present', 'installed', 'physical-presence', ?
      FROM installation_lifecycle_event WHERE revision=3
    `).run(event.operationId, event.proof.reference)
    return event
  })
  open([device], journal => {
    assert.throws(() => journal.read(scope, target), missing)
    assert.throws(() => journal.record(scope, target, confirmation), missing)
  })
})
