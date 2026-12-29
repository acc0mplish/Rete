import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { channelFixture, host, labels, operator } from './tests/support-channel-fixture.mjs'

for (const transport of labels) {
  test(`${transport} offline stop fences queued delivery before host cleanup and survives database reopen`, t => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-support-channel-'))
    let path = join(directory, 'support.sqlite')
    const time = { elapsed: 0 }
    let db
    function reopen() {
      db?.close()
      db = new DatabaseSync(path)
      return channelFixture(db, time)
    }
    t.after(() => {
      db?.close()
      rmSync(directory, { recursive: true, force: true })
    })
    let fixture = reopen()
    const assertProjections = (stopId, state, reason, cleanup) => {
      const [hostView, operatorView] = fixture.projections(transport)
      assert.deepEqual(hostView, operatorView)
      assert.deepEqual(hostView, { id: transport, siteId: 'west', transport, stopId, state, reason, cleanup })
    }
    const pending = { input: 'pending', transfer: 'pending', grant: 'pending' }
    const confirmed = { input: 'confirmed', transfer: 'confirmed', grant: 'confirmed' }
    for (const kind of ['input', 'transfer']) {
      fixture.store.openChannel(operator, transport, kind, fixture.approval(transport, kind, 'approve'))
      fixture.store.queueFrame(operator, transport, kind)
    }

    const live = { open: true, queued: true }
    const closed = { open: false, queued: false }
    const activity = () => fixture.store.hostChannelActivity(host, transport)
    assert.deepEqual(activity(), { input: live, transfer: live })
    const stopId = fixture.stop(transport)
    assert.equal(fixture.store.canReconnect(operator, transport), false)
    assertProjections(stopId, 'pending', 'awaiting-host', pending)
    assert.throws(() => fixture.store.queueFrame(operator, transport, 'input'), { code: 'session-stopping' })
    assert.throws(() => fixture.store.receiveFrame(host, transport, 'transfer'), { code: 'session-stopping' })
    fixture.store.markUnreached(operator, transport, stopId)
    assertProjections(stopId, 'unreached', 'host-unavailable', pending)
    assert.deepEqual(activity(), { input: live, transfer: live })
    assert.throws(() => fixture.store.confirmStop(operator, transport, { stopId, receipt: null }),
      { code: 'unverified-stop' })

    db.close()
    db = undefined
    const renamed = join(directory, 'renamed.sqlite')
    renameSync(path, renamed)
    path = renamed
    fixture = reopen()
    assert.deepEqual(activity(), { input: live, transfer: live })
    assertProjections(stopId, 'unreached', 'host-unavailable', pending)
    assert.throws(() => fixture.store.receiveStop({ ...host, id: 'other' }, transport, stopId),
      { code: 'not-found' })
    assert.equal(fixture.store.receiveStop(host, transport, stopId, 'input').receipt, null)
    assert.deepEqual(activity(), { input: closed, transfer: live })
    assertProjections(stopId, 'pending', 'cleanup-incomplete', { ...pending, input: 'confirmed' })
    db.exec(`
      CREATE TEMP TRIGGER reject_channel_receipt BEFORE UPDATE ON support_session
      WHEN json_extract(NEW.state, '$.stop.receipt') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'synthetic receipt write failure'); END;
    `)
    assert.throws(() => fixture.store.receiveStop(host, transport, stopId), /synthetic receipt write failure/)
    assert.deepEqual(activity(), { input: closed, transfer: closed })
    assertProjections(stopId, 'pending', 'cleanup-incomplete', { ...pending, input: 'confirmed' })
    db.exec('DROP TRIGGER reject_channel_receipt')
    const reply = fixture.store.receiveStop(host, transport, stopId)
    assert.ok(reply.receipt)
    assert.deepEqual(activity(), { input: closed, transfer: closed })
    assertProjections(stopId, 'pending', 'awaiting-receipt', confirmed)

    fixture = reopen()
    assert.deepEqual(fixture.store.receiveStop(host, transport, stopId), reply)
    fixture.store.confirmStop(operator, transport, reply)
    fixture = reopen()
    assertProjections(stopId, 'terminated', 'confirmed', confirmed)
    assert.equal(fixture.stop(transport), stopId)
    assert.equal(fixture.store.canReconnect(operator, transport), false)
    assert.throws(() => fixture.store.openChannel(operator, transport, 'input', 'old-proof'),
      { code: 'session-stopping' })
    assert.throws(() => fixture.store.receiveFrame(host, transport, 'input'), { code: 'session-stopping' })
  })
}
