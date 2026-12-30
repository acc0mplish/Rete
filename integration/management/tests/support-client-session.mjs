import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { hostFixture, host, operator } from './support-host-fixture.mjs'

export const supportAction = { userId: 'user', hostId: host.id, operation: 'input', parameters: {} }

export function clientSupportServer(t) {
  const fixture = hostFixture(t, { persistent: true })
  const { support } = fixture
  const { path } = fixture

  function read(id) {
    using db = new DatabaseSync(path, { readOnly: true })
    const row = db.prepare('SELECT binding, state FROM support_session WHERE generation = ? AND id = ?')
      .get(host.generation, id)
    assert.ok(row)
    return { binding: JSON.parse(row.binding), state: JSON.parse(row.state) }
  }

  function receipts(id, stopId) {
    const { state } = read(id)
    const { stop, hostOwner, hostRelease } = state
    if (stop?.id !== stopId || stop.state !== 'terminated') return null
    const owner = hostOwner ?? hostRelease
    assert.ok(owner)
    const { organizationId, generation, instance, sessionId, attempt } = owner
    assert.deepEqual([organizationId, generation, sessionId], [host.organizationId, host.generation, id])
    assert.deepEqual(stop.hostReceipt, { organizationId, generation, instance, sessionId, attempt, stopId })
    assert.equal(stop.receipt, attempt)
    assert.ok(attempt)
    assert.deepEqual(support.hostChannelActivity(host, id), {
      input: { open: false, queued: false }, transfer: { open: false, queued: false },
    })
    assert.deepEqual(support.hostActivity(host, id), { input: false, transfer: false })
    assert.equal(state.grantRevoked, true)
    for (const effect of ['input', 'transfer', 'grant']) assert.ok(stop.effects[effect])
    if (hostRelease) assert.ok(hostRelease.release)
    return {
      client: stop.effects.input, transfer: stop.effects.transfer, host: stop.receipt,
      grant: stop.effects.grant, release: hostRelease?.release ?? null,
    }
  }

  return {
    fixture, support, read, receipts,
    start(id) { return support.requestStop(operator, id).id },
    settle(id, stopId, options) { return support.settleHostStop(operator, host, id, stopId, options) },
    approval(id) {
      const { id: approval } = support.requestConsent(operator, id, supportAction)
      support.decideConsent(host, id, approval, supportAction, 'approve')
      return approval
    },
  }
}
