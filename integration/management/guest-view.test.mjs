import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createGuestView } from './registry/guest-view.mjs'
import { ROOM_GUEST_FIXTURE_SOURCE } from './registry/room-guest.mjs'
import { ROOM_INVITATION_TTL_MS } from './registry/room-invitations.mjs'

const gates = {
  includedInBuild: true,
  enabled: true,
  organizationAllows: true,
  entitled: true,
  supportsViewOnly: true,
}
const denied = { status: 'denied' }
const setup = overrides => createGuestView({
  source: ROOM_GUEST_FIXTURE_SOURCE, gates, now: () => 100, ...overrides,
})

test('requires the fixed fixture source, clock and all gates', () => {
  for (const source of [undefined, 'https://external.invalid', ROOM_GUEST_FIXTURE_SOURCE + '/']) {
    assert.equal(setup({ source }), undefined)
  }
  assert.equal(setup({ now: undefined }), undefined)
  for (const gate of Object.keys(gates)) {
    assert.equal(setup({ gates: { ...gates, [gate]: false } }), undefined)
  }
})

test('requires independent guest and joining tab identities and limits actions to view only', () => {
  const view = setup()
  const { operator, guest } = view
  const tab = { id: 1 }
  const otherTab = { id: 1 }
  const otherFixture = setup()
  assert.equal(view.issue({ ...operator }), false)
  assert.equal(view.issue(otherFixture.operator), false)
  assert.deepEqual(view.request(guest, tab, 'join', view.revision), denied)
  assert.equal(view.issue(operator), true)
  for (const actor of [operator, { ...guest }, otherFixture.guest, undefined]) {
    assert.deepEqual(view.request(actor, tab, 'join', view.revision), denied)
  }
  for (const invalidTab of [undefined, null, 'tab', 1]) {
    assert.deepEqual(view.request(guest, invalidTab, 'join', view.revision), denied)
  }
  assert.deepEqual(view.request(guest, tab, 'frame', view.revision), denied)
  assert.deepEqual(view.request(guest, tab, 'join', view.revision), { status: 'joined' })
  assert.equal(view.issue(operator), false)
  assert.equal(view.revoke(guest), false)
  assert.equal(view.revoke({ ...operator }), false)

  for (const action of ['join', 'frame', 'leave']) {
    assert.deepEqual(view.request(guest, otherTab, action, view.revision), denied)
    assert.deepEqual(view.request(otherFixture.guest, tab, action, view.revision), denied)
  }
  for (const action of ['join', 'input', 'device', 'terminal', 'toString', { action: 'frame' }]) {
    assert.deepEqual(view.request(guest, tab, action, view.revision), denied)
  }
  for (let tile = 0; tile < 24; tile++) {
    assert.deepEqual(view.request(guest, tab, 'frame', view.revision), {
      status: 'frame', sequence: tile + 1, column: tile % 6, row: Math.floor(tile / 6),
    })
  }
  assert.deepEqual(view.request(guest, tab, 'frame', view.revision), {
    status: 'frame', sequence: 25, column: 0, row: 0,
  })
  assert.deepEqual(view.request(guest, tab, 'leave', view.revision), { status: 'left' })
  assert.deepEqual(view.request(guest, tab, 'frame', view.revision), denied)
  assert.deepEqual(view.request(guest, otherTab, 'join', view.revision), denied)
  assert.equal(view.issue(operator), true)
  assert.deepEqual(view.request(guest, otherTab, 'join', view.revision), { status: 'joined' })
  assert.deepEqual(view.request(guest, tab, 'frame', view.revision), denied)
  assert.deepEqual(view.request(guest, otherTab, 'frame', view.revision), {
    status: 'frame', sequence: 1, column: 0, row: 0,
  })
})

test('expired invitations stay consumed after clock rollback and fresh issuance works', () => {
  let time = 100
  const view = setup({ now: () => time })
  const { operator, guest } = view
  const tab = {}
  assert.equal(view.issue(operator), true)
  time += ROOM_INVITATION_TTL_MS
  assert.deepEqual(view.request(guest, tab, 'join', view.revision), denied)
  time--
  assert.deepEqual(view.request(guest, tab, 'join', view.revision), denied)
  assert.equal(view.issue(operator), true)
  time += ROOM_INVITATION_TTL_MS - 1
  assert.deepEqual(view.request(guest, tab, 'join', view.revision), { status: 'joined' })
})

test('revocation clears pending invitations and immediately denies active frames', () => {
  const view = setup()
  const { operator, guest } = view
  const tab = {}
  assert.equal(view.revoke(operator), false)
  assert.equal(view.issue(operator), true)
  assert.equal(view.revoke(operator), true)
  assert.deepEqual(view.request(guest, tab, 'join', view.revision), denied)
  assert.equal(view.issue(operator), true)
  assert.deepEqual(view.request(guest, tab, 'join', view.revision), { status: 'joined' })
  assert.deepEqual(view.request(guest, tab, 'frame', view.revision), {
    status: 'frame', sequence: 1, column: 0, row: 0,
  })
  assert.equal(view.revoke(operator), true)
  for (const action of ['frame', 'join', 'leave', 'input']) {
    assert.deepEqual(view.request(guest, tab, action, view.revision), denied)
  }
  assert.equal(view.revoke(operator), false)
})

test('gate loss or close permanently disables pending and active views', () => {
  const disable = [
    ...Object.keys(gates).map(gate => view => view.updateGates({ ...gates, [gate]: false })),
    view => view.close(),
  ]
  for (const block of disable) {
    for (const joined of [false, true]) {
      const view = setup()
      const { operator, guest } = view
      const tab = {}
      assert.equal(view.issue(operator), true)
      if (joined) assert.deepEqual(view.request(guest, tab, 'join', view.revision), { status: 'joined' })
      view.updateGates({ ...gates })
      assert.equal(view.request(guest, tab, 'frame', view.revision).status, joined ? 'frame' : 'denied')
      block(view)
      view.updateGates(gates)
      for (const action of ['join', 'frame', 'leave', 'input', 'device', 'terminal']) {
        assert.deepEqual(view.request(guest, tab, action, view.revision), denied)
      }
      assert.equal(view.issue(operator), false)
      assert.equal(view.revoke(operator), false)
    }
  }
})

test('presentation checks are single use and observers cannot outlive participation', () => {
  const view = setup()
  const { guest, operator } = view
  const tab = {}
  for (const end of ['revoke', 'leave', 'close']) {
    assert.equal(view.issue(operator), true)
    assert.equal(view.request(guest, tab, 'join', view.revision).status, 'joined')
    assert.equal(view.observe(operator, tab, view.revision), undefined)
    assert.equal(view.observe(guest, {}, view.revision), undefined)
    const check = view.observe(guest, tab, view.revision)
    assert.equal(check(0), true)
    assert.equal(check(1), false)
    const first = view.request(guest, tab, 'frame', view.revision)
    assert.equal(check(first.sequence), true)
    assert.equal(check(first.sequence), false)
    const pending = view.request(guest, tab, 'frame', view.revision)
    if (end === 'leave') view.request(guest, tab, 'leave', view.revision)
    else view[end](operator)
    assert.equal(check(0), false)
    assert.equal(check(pending.sequence), false)
  }
})

test('only the joining tab can disconnect and a lost heartbeat retires the next observer', async () => {
  const view = setup()
  const { guest, operator } = view
  const tab = {}
  assert.equal(view.issue(operator), true)
  assert.equal(view.request(guest, tab, 'join', view.revision).status, 'joined')
  const old = view.observe(guest, tab, view.revision)
  assert.equal(view.disconnect(operator, tab, view.revision), false)
  assert.equal(view.disconnect(guest, {}, view.revision), false)
  assert.equal(view.disconnect(guest, tab, view.revision), true)
  assert.equal(old(0), false)
  assert.equal(view.issue(operator), true)
  assert.equal(view.request(guest, tab, 'join', view.revision).status, 'joined')
  const check = view.observe(guest, tab, view.revision)
  assert.equal(check(0), true)
  await new Promise(resolve => setTimeout(resolve, 2100))
  assert.equal(check(0), false)
  assert.deepEqual(view.request(guest, tab, 'frame', view.revision), denied)
  assert.equal(view.issue(operator), true)
  view.close()
})

test('same tab cannot replay a prior participation against a new approval', () => {
  const view = setup(), { guest, operator } = view, tab = {}
  assert.ok(view.issue(operator))
  const old = view.revision
  assert.equal(view.request(guest, tab, 'join', old).status, 'joined')
  const heartbeat = view.observe(guest, tab, old)
  assert.ok(view.revoke(operator) && view.issue(operator))
  const current = view.revision
  assert.deepEqual(view.request(guest, tab, 'join', old), denied)
  assert.equal(view.request(guest, tab, 'join', current).status, 'joined')
  assert.equal(heartbeat(0), false)
  assert.equal(view.disconnect(guest, tab, old), false)
  for (const action of ['frame', 'leave']) assert.deepEqual(view.request(guest, tab, action, old), denied)
  const check = view.observe(guest, tab, current)
  assert.ok(check(0))
  assert.equal(view.request(guest, tab, 'frame', current).sequence, 1)
  assert.ok(check(1))
  assert.equal(view.request(guest, tab, 'leave', current).status, 'left')
})
