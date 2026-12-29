import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { at, device, identity, idle, operationFixture } from './report-operation-evidence.mjs'
import { runWatchOnce } from './watch-once.mjs'
import { inspectWatch } from './watch-recovery.mjs'

for (const boundary of ['start', 'report']) {
  test(`older server backup cannot replay a journaled watch after lost ${boundary} ACK`, {
    skip: process.platform === 'win32' || !process.getuid,
  }, async t => {
    const f = operationFixture(t)
    assert.deepEqual(f.report(1), { accepted: true })
    const { operationId } = f.watch()
    f.snapshot()

    const save = sequence => writeFile(f.state,
      JSON.stringify({ ...identity, fingerprint: device.fingerprint, sequence }) + '\n', { mode: 0o600 })
    await save(1)
    const journal = f.state + '.watch-' + operationId + '.jsonl'
    const lostAck = new Error('Synthetic ACK loss')
    let startRequest
    const transmissions = []
    const exchange = sequence => ({
      body: { ...identity, sequence, os: 'linux', version: '1.0.0' },
      state: f.state,
      signal: new AbortController().signal,
      persistSequence: () => save(sequence),
      lease: async (_url, _tls, body) => {
        const reply = f.lease(body)
        if (body.action === 'start') {
          assert.equal(reply.state, 'started')
          startRequest = body
          if (boundary === 'start') throw lostAck
        }
        return reply
      },
      send: async (_url, _tls, body) => {
        transmissions.push(body.sequence)
        assert.deepEqual(f.report(body.sequence), { accepted: true })
        throw lostAck
      },
    })

    f.time(1000)
    await assert.rejects(runWatchOnce(exchange(2)), error => error === lostAck)
    assert.equal(startRequest.operationId, operationId)
    assert.equal(startRequest.attempt, 1)
    assert.equal(f.view().attempts[0].state, boundary === 'start' ? 'started' : 'received')
    const evidence = {
      phase: boundary === 'start' ? 'starting' : 'sending',
      attempt: 1, sequence: 2, localSequence: 2, state: 'checking',
    }
    assert.deepEqual(await inspectWatch(f.state, operationId), evidence)
    const originalJournal = await readFile(journal, 'utf8')

    f.restore()
    assert.deepEqual(f.view().attempts, [])
    assert.deepEqual(f.readiness(2), { state: 'ahead', hasReport: true, collectionOutage: false })
    assert.deepEqual(f.lease(startRequest), idle)
    f.time(2000)
    const actions = []
    await assert.rejects(runWatchOnce({
      ...exchange(3),
      lease: async (_url, _tls, body) => {
        actions.push(body.action)
        const reply = f.lease(body)
        assert.equal(reply.operationId, operationId)
        assert.equal(reply.attempt, 1)
        return reply
      },
      persistSequence: () => assert.fail('Journal conflict must precede sequence persistence'),
    }), { code: 'EEXIST', message: 'Watch journal already exists' })
    assert.deepEqual(actions, ['claim'])
    assert.deepEqual(transmissions, boundary === 'start' ? [] : [2])
    assert.equal(await readFile(journal, 'utf8'), originalJournal)
    assert.deepEqual(await inspectWatch(f.state, operationId), evidence)
    assert.equal(f.view().attempts[0].startedAt, null)

    // A fresh periodic report can acknowledge reachability without replaying the watch.
    f.time(3000)
    await save(3)
    assert.deepEqual(f.report(3), { accepted: true })
    assert.deepEqual(f.readiness(3), { state: 'current', hasReport: true, collectionOutage: false })
    assert.equal(f.view().watch.sequence, 3)
    assert.equal(f.view().attempts[0].state, 'closed')
    assert.deepEqual(await inspectWatch(f.state, operationId), { ...evidence, localSequence: 3 })
    for (const sequence of [2, 3]) {
      assert.throws(() => f.report(sequence), { status: 409, code: 'invalid-sequence' })
    }
    assert.deepEqual(f.lease(startRequest), idle)
  })
}

test('direct report before any read rejects a restored watch with a lowered baseline', t => {
  const f = operationFixture(t)
  assert.deepEqual(f.report(5), { accepted: true })
  f.watch()
  const damage = 'UPDATE report_watch SET baseline_sequence = 4 WHERE baseline_sequence = 5'
  f.withDatabase(db => assert.equal(db.prepare(damage).run().changes, 1))
  f.snapshot()
  f.restore()
  f.time(1000)
  assert.throws(() => f.report(6), { status: 503, code: 'unavailable' })
  assert.deepEqual(f.detail().recentReports.map(report => report.sequence), [5])
  const states = 'SELECT state FROM report_watch UNION ALL SELECT state FROM report_watch_audit'
  f.withDatabase(db => assert.deepEqual(db.prepare(states).all().map(row => row.state), ['waiting', 'waiting']))
})

for (const [name, claimAt, original, extended, reportAt] of [
  ['lease duration', 0, 60_000, 120_000, 61_000],
  ['watch cutoff', 870_000, 900_000, 930_000, 899_999],
]) {
  test(`direct report rolls back after restore extends the ${name}`, t => {
    const f = operationFixture(t)
    assert.deepEqual(f.report(1), { accepted: true })
    f.watch()
    f.time(claimAt)
    const { reply, start } = f.claim(2)
    assert.equal(reply.expiresAt, at(original))
    assert.equal(f.lease(start).state, 'started')
    f.withDatabase(db => {
      const update = db.prepare("UPDATE report_lease SET expires_at = ? WHERE state = 'started'")
      assert.equal(update.run(at(extended)).changes, 1)
    })
    f.snapshot()
    f.restore()
    f.time(reportAt)
    assert.throws(() => f.report(2), { status: 503, code: 'unavailable' })
    assert.deepEqual(f.detail().recentReports.map(report => report.sequence), [1])
    f.withDatabase(db => {
      assert.equal(db.prepare('SELECT state FROM report_watch').get().state, 'waiting')
      assert.equal(db.prepare('SELECT state FROM report_lease').get().state, 'started')
      assert.equal(db.prepare('SELECT count(*) AS count FROM report_watch_audit').get().count, 1)
      assert.equal(db.prepare('SELECT count(*) AS count FROM report_lease_audit').get().count, 2)
    })
  })
}

for (const [offset, watchState, leaseState] of [
  [899_999, 'received', 'received'],
  [900_000, 'expired', 'checking'],
]) {
  test(`direct report at +${offset}ms respects the restored watch cutoff`, t => {
    const f = operationFixture(t)
    f.watch()
    f.time(870_000)
    const { start } = f.claim(1)
    assert.equal(f.lease(start).state, 'started')
    f.snapshot()
    f.restore()
    f.time(offset)
    assert.deepEqual(f.report(1), { accepted: true })
    const { watch, attempts } = f.view()
    assert.equal(watch.state, watchState)
    assert.equal(attempts[0].state, leaseState)
    assert.equal(attempts[0].expiresAt, at(900_000))
  })
}

for (const [loss, sql, removed, retry] of [
  ['start audit', "DELETE FROM report_lease_audit WHERE state = 'started'", 1],
  ['all lease audits', 'DELETE FROM report_lease_audit', 2],
  ['only lease row', 'DELETE FROM report_lease', 1],
  ['latest lease after expiry', 'DELETE FROM report_lease WHERE attempt = 2', 1, true],
  ['prior expiry audit', "DELETE FROM report_lease_audit WHERE state = 'expired'", 1, true],
]) {
  test(`direct report rolls back before any watch read after restore loses ${loss}`, t => {
    const f = operationFixture(t)
    assert.deepEqual(f.report(1), { accepted: true })
    f.watch()
    if (retry) {
      assert.equal(f.claim(2).reply.state, 'leased')
      f.time(60_000)
    }
    const { reply, start } = f.claim(2)
    assert.equal(reply.attempt, retry ? 2 : 1)
    assert.equal(f.lease(start).state, 'started')
    const history = db => [
      db.prepare('SELECT * FROM report_watch').all(),
      db.prepare('SELECT * FROM report_watch_audit ORDER BY ordinal').all(),
      db.prepare('SELECT * FROM report_lease ORDER BY attempt').all(),
      db.prepare('SELECT * FROM report_lease_audit ORDER BY ordinal').all(),
    ]
    let damaged
    f.withDatabase(db => {
      assert.equal(db.prepare(sql).run().changes, removed)
      damaged = history(db)
      assert.equal(damaged[0][0].state, 'waiting')
    })
    f.snapshot()
    f.restore()
    f.time(retry ? 61_000 : 1000)
    assert.throws(() => f.report(2), { status: 503, code: 'unavailable' })
    f.withDatabase(db => assert.deepEqual(history(db), damaged))
    assert.deepEqual(f.readiness(2), { state: 'ahead', hasReport: true, collectionOutage: false })
    assert.deepEqual(f.detail().recentReports.map(report => report.sequence), [1])
    if (damaged[2].at(-1)?.state === 'started') assert.deepEqual(f.claim(3).reply, idle)
  })
}
