import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSupportAssignment } from './registry/support-assignment.mjs'
import { admin, device, fixture, start, viewer } from './tests/relay-alerts-fixture.mjs'

const host = { id: 'host', issuer: 'synthetic', subject: 'host' }
const user = { id: 'user', issuer: 'synthetic', subject: 'user' }
const otherOperator = { ...admin }
const sample = (observedAt = Date.now()) => ({ observedAt, rttMs: 25, lossPermille: 9, codec: 'av1High' })

function setup(t, readQuality = () => sample()) {
  const target = device(1)
  const fleet = fixture(t, [target])
  const binding = fleet.binding(target)
  const expiresAt = start + 120_000
  let scopeOverride, transport = 'direct', reads = 0
  const support = createSupportAssignment({
    db: fleet.db, registry: fleet.registry, organizationId: 'org', synthetic: true,
    monotonicNow: () => Date.now() - start,
    resolveTarget: () => ({ host, user, expiresAt, operations: ['inspect'], transport }),
    verifyContext(actor) {
      const role = actor === admin ? 'dispatcher' : actor === host ? 'host' : actor === user ? 'user' : 'operator'
      const scopeRevision = role === 'operator' || role === 'dispatcher'
        ? scopeOverride ?? fleet.registry.me(actor).scopeRevision : undefined
      return { actor, role, organizationId: 'org', synthetic: true, revision: 'current',
        scopeRevision, binding, site: target.site }
    },
    readQuality(id) {
      reads++
      return readQuality(id)
    },
  })
  const command = (action, revision) => ({
    action, revision, site: target.site, deviceId: target.id, generation: target.generation,
    authorityRevision: 'current',
  })
  function activate(owner, claim) {
    const ack = support.mutate(owner, command('controller-ack', claim.revision))
    return support.mutate(host, command('host-ack', ack.revision))
  }
  const opened = support.mutate(admin, command('open', null))
  const claim = support.mutate(viewer, command('claim', opened.revision))
  const id = claim.assignmentId
  return {
    support, id, expiresAt,
    get reads() { return reads },
    activate: () => activate(viewer, claim),
    revoke: active => support.mutate(admin, command('revoke', active.revision)),
    stop: () => support.receiveStop(host, id),
    finishStop: (revoked, receipt) => support.confirmStop(host, id, command('host-stop', revoked.revision), receipt),
    replace(stopped) {
      const next = support.mutate(otherOperator, command('claim', stopped.revision))
      activate(otherOperator, next)
      return next.assignmentId
    },
    staleScope() { scopeOverride = 'previous-scope' },
    stalePin() { transport = 'relay' },
  }
}

test('quality requires both acknowledgments, the assigned operator, and current scope', async t => {
  const f = setup(t, id => {
    assert.equal(id, f.id)
    return { ...sample(), deviceId: 'pc-1', operator: viewer, screen: 'private' }
  })
  const read = actor => f.support.readSessionQuality(actor, f.id)
  await assert.rejects(read(viewer), { status: 409 })
  assert.equal(f.reads, 0)
  f.activate()
  for (const actor of [otherOperator, admin, host, user]) {
    await assert.rejects(read(actor), { status: 403 })
  }
  await assert.rejects(f.support.readSessionQuality(viewer, 'missing'), { status: 409 })
  assert.equal(f.reads, 0)
  assert.deepEqual(await read(viewer), sample(start))
  f.staleScope()
  await assert.rejects(read(viewer), { status: 403 })
  assert.equal(f.reads, 1)
})

test('expired grant and stale target pin deny provider access', async t => {
  await t.test('grant expiry', async t => {
    const f = setup(t)
    f.activate()
    t.mock.timers.setTime(f.expiresAt)
    await assert.rejects(f.support.readSessionQuality(viewer, f.id), { code: 'grant-expired' })
    assert.equal(f.reads, 0)
  })
  await t.test('changed target', async t => {
    const f = setup(t)
    f.activate()
    f.stalePin()
    await assert.rejects(f.support.readSessionQuality(viewer, f.id), { status: 409 })
    assert.equal(f.reads, 0)
  })
})

test('revoke and stop discard reads, including a response from a replaced assignment', async t => {
  let release
  let pending = false
  const f = setup(t, () => pending ? new Promise(resolve => { release = resolve }) : sample())
  const active = f.activate()
  const read = () => f.support.readSessionQuality(viewer, f.id)
  assert.deepEqual(await read(), sample(start))
  pending = true
  const late = read()
  assert.equal(typeof release, 'function')
  const revoked = f.revoke(active)
  await assert.rejects(read(), { status: 409 })
  const receipt = f.stop()
  await assert.rejects(read(), { status: 409 })
  const stopped = f.finishStop(revoked, receipt)
  await assert.rejects(read(), { status: 409 })
  const next = f.replace(stopped)
  assert.notEqual(next, f.id)
  pending = false
  release(sample())
  await assert.rejects(late, { status: 409 })
  await assert.rejects(f.support.readSessionQuality(viewer, next), { status: 403 })
  assert.deepEqual(await f.support.readSessionQuality(otherOperator, next), sample(start))
  assert.equal(f.reads, 3)
})

test('rechecks scope, target pin, and expiry after provider completion', async t => {
  for (const [label, change, error] of [
    ['scope', f => f.staleScope(), { status: 403 }],
    ['pin', f => f.stalePin(), { status: 409 }],
    ['expiry', (f, t) => t.mock.timers.setTime(f.expiresAt), { code: 'grant-expired' }],
  ]) {
    await t.test(label, async t => {
      const f = setup(t, () => {
        change(f, t)
        return sample()
      })
      f.activate()
      await assert.rejects(f.support.readSessionQuality(viewer, f.id), error)
      assert.equal(f.reads, 1)
    })
  }
})
