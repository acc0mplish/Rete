import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { test } from 'node:test'
import { createGuestView } from './registry/guest-view.mjs'
import { ROOM_GUEST_FIXTURE_SOURCE } from './registry/room-guest.mjs'
import { signRoomApproval } from './registry/room-approval.mjs'

const host = generateKeyPairSync('ed25519')
const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true,
  entitled: true, supportsViewOnly: true,
}

test('signed action follows the guest participation, exact tab and presented frame', t => {
  let now = 10
  const view = createGuestView({
    source: ROOM_GUEST_FIXTURE_SOURCE, gates, now: () => now, hostApprovalKey: host.publicKey,
  })
  t.after(view.close)
  const { operator, guest } = view
  const tab = {}, other = {}
  function join(target) {
    assert.equal(view.issue(operator), true)
    const revision = view.revision
    assert.deepEqual(view.request(guest, target, 'join', revision), { status: 'joined' })
    assert.deepEqual(view.request(guest, target, 'join', revision), { status: 'denied' })
    return { revision, present: view.observe(guest, target, revision) }
  }
  const { revision, present } = join(tab)
  const reason = (kind, sequence, target = tab, expected = revision, actor = guest) =>
    view.requestAction(actor, target, kind, expected, sequence).reason
  const sign = (expiresAt, fields = {}, expected = revision) => signRoomApproval(host.privateKey, {
    ...view.proposeAction(operator, expected), expiresAt, ...fields,
  })

  assert.equal(view.request(guest, tab, 'frame', revision).sequence, 1)
  assert.equal(reason('basic-indicator', 1), 'binding-stale')
  assert.equal(present(1), true)
  assert.equal(reason('basic-indicator', 1), 'approval-required')
  const initial = sign(20)
  assert.equal(view.approveAction(guest, initial, revision), false)
  assert.equal(view.approveAction(operator, sign(20, { viewer: 2 }), revision), false)
  assert.equal(view.approveAction(operator, initial.slice(0, -1), revision), false)
  assert.equal(view.approveAction(operator, initial, revision), true)
  assert.equal(reason('status', 1), 'approved')
  assert.equal(reason('basic-indicator', 1), 'approved')
  for (const kind of ['device', 'file', 'shell']) {
    assert.equal(reason(kind, 1), 'outside-web-grade')
  }
  assert.equal(reason('basic-indicator', 1, other), 'binding-stale')
  assert.equal(reason('basic-indicator', 1, tab, revision, operator), 'binding-stale')
  assert.equal(view.request(guest, tab, 'frame', revision).sequence, 2)
  assert.equal(reason('basic-indicator', 1), 'binding-stale')
  assert.equal(reason('basic-indicator', 2), 'binding-stale')
  assert.equal(present(2), true)
  assert.equal(reason('basic-indicator', 2), 'approved')
  now = 20
  assert.equal(reason('basic-indicator', 2), 'approval-required')
  assert.equal(view.approveAction(operator, initial, revision), false)
  const revoked = sign(30)
  assert.equal(view.approveAction(operator, revoked, revision), true)
  assert.equal(view.revokeAction(guest, revision), false)
  assert.equal(view.revokeAction(operator, revision), true)
  assert.equal(view.approveAction(operator, revoked, revision), false)
  assert.equal(reason('basic-indicator', 2), 'approval-required')

  const departed = sign(30)
  assert.equal(view.approveAction(operator, departed, revision), true)
  assert.equal(view.revoke(operator), true)
  const replacement = join(other)
  assert.equal(view.request(guest, other, 'frame', replacement.revision).sequence, 1)
  assert.equal(replacement.present(1), true)
  assert.equal(view.approveAction(operator, departed, revision), false)
  assert.equal(reason('basic-indicator', 1, other), 'binding-stale')
  assert.equal(reason('basic-indicator', 1, other, replacement.revision), 'approval-required')
  assert.equal(view.proposeAction(operator, revision), undefined)
  assert.equal(view.proposeAction(operator), undefined)
  const next = sign(40, {}, replacement.revision)
  assert.equal(view.approveAction(operator, next, revision), false)
  assert.equal(view.approveAction(operator, next, replacement.revision), true)
  assert.equal(view.revokeAction(operator, revision), false)
  assert.equal(reason('basic-indicator', 1, other, replacement.revision), 'approved')
  view.updateGates({ ...gates, entitled: false })
  assert.equal(reason('basic-indicator', 1, other, replacement.revision), 'binding-stale')
})
