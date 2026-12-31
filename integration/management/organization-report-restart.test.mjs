import assert from 'node:assert/strict'
import test from 'node:test'
import { createReportRegistryFixture } from './organization/report-control/registry-fixture.mjs'

const staleAssignment = { status: 409, code: 'stale-assignment' }
const staleControl = { status: 409, code: 'stale-control' }

test('four-argument report control rejects an old assignment even with a current raw revision', t => {
  const f = createReportRegistryFixture(t)
  const { actor, target, peer, replacement } = f
  f.assignGroup(target.id, 'Original')
  f.assignGroup(peer.id, 'Independent')
  assert.deepEqual(f.report(target, 1), { accepted: true })

  const prior = f.detail()
  const suspend = { action: 'suspend', revision: prior.reportControl.revision }
  f.assignGroup(target.id, 'Reassigned')
  const moved = f.detail()
  const untouchedPeer = f.detail(peer.id).reportControl
  assert.equal(moved.group.label, 'Reassigned')
  assert.notEqual(moved.group.id, prior.group.id)
  assert.notEqual(moved.group.id, f.detail(peer.id).group.id)
  assert.notEqual(moved.editVersion, prior.editVersion)
  assert.deepEqual(moved.reportControl, prior.reportControl)

  const before = f.storedControl()
  assert.deepEqual(before, { states: [], events: [] })
  assert.throws(() => f.registry.controlReport(actor, target.id, suspend, prior.editVersion), staleAssignment)
  assert.deepEqual(f.storedControl(), before)
  assert.deepEqual(f.detail().reportControl, moved.reportControl)

  const paused = f.registry.controlReport(actor, target.id, suspend, moved.editVersion)
  assert.equal(paused.suspended, true)
  assert.deepEqual(paused.events.map(({ action, actor }) => [action, actor]), [['suspend', actor.id]])
  const committed = f.storedControl()
  assert.deepEqual(committed.states, [{ id: target.id, generation: 1, suspended: 1, revision: 1 }])
  assert.equal(committed.events.length, 1)
  assert.throws(() => f.registry.controlReport(actor, target.id, suspend, moved.editVersion), staleControl)
  assert.throws(() => f.report(target, 2), { status: 403, code: 'forbidden' })
  assert.deepEqual(f.detail(peer.id).reportControl, untouchedPeer)
  assert.deepEqual(f.report(peer, 1), { accepted: true })
  assert.deepEqual(f.storedControl(), committed)

  f.restart()
  const restarted = f.detail()
  assert.deepEqual(f.storedControl(), committed)
  assert.deepEqual(restarted.reportControl, { ...paused, revision: restarted.reportControl.revision })
  assert.notEqual(restarted.reportControl.revision, paused.revision)
  assert.throws(() => f.report(target, 2), { status: 403, code: 'forbidden' })
  assert.throws(() => f.registry.controlReport(actor, target.id, {
    action: 'resume', revision: paused.revision,
  }, restarted.editVersion), staleControl)
  assert.deepEqual(f.storedControl(), committed)

  const resumed = f.registry.controlReport(actor, target.id, {
    action: 'resume', revision: restarted.reportControl.revision,
  }, restarted.editVersion)
  assert.equal(resumed.suspended, false)
  assert.deepEqual(resumed.events.map(event => event.action), ['resume', 'suspend'])
  assert.deepEqual(f.report(target, 2), { accepted: true })
  const resumedRows = f.storedControl()
  assert.deepEqual(resumedRows.states, [{ id: target.id, generation: 1, suspended: 0, revision: 2 }])
  assert.deepEqual(resumedRows.events.map(row => row.action), ['suspend', 'resume'])

  const current = f.detail()
  const oldGeneration = f.registry.controlReport(actor, target.id, {
    action: 'suspend', revision: current.reportControl.revision,
  }, current.editVersion)
  const oldRows = f.storedControl()
  f.restart(replacement)
  const fresh = f.detail()
  assert.equal(fresh.reportControl.generation, 2)
  assert.equal(fresh.reportControl.suspended, false)
  assert.deepEqual(fresh.reportControl.events, [])
  assert.throws(() => f.registry.controlReport(actor, target.id, {
    action: 'suspend', revision: oldGeneration.revision,
  }, fresh.editVersion), staleControl)
  assert.deepEqual(f.report(replacement, 1), { accepted: true })
  assert.deepEqual(f.storedControl(), oldRows)
})

test('legacy three-argument control still accepts a current raw revision after group reassignment', t => {
  const f = createReportRegistryFixture(t)
  const { actor, target } = f
  f.assignGroup(target.id, 'Original')
  const prior = f.detail()
  const body = { action: 'suspend', revision: prior.reportControl.revision }
  f.assignGroup(target.id, 'Reassigned')
  const moved = f.detail()
  assert.notEqual(moved.editVersion, prior.editVersion)
  assert.equal(moved.reportControl.revision, body.revision)
  const paused = f.registry.controlReport(actor, target.id, body)
  assert.equal(paused.suspended, true)
  const committed = f.storedControl()
  assert.equal(committed.events.length, 1)
  assert.throws(() => f.registry.controlReport(actor, target.id, body), staleControl)
  assert.deepEqual(f.storedControl(), committed)
})
