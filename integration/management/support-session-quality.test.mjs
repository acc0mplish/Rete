import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createSyntheticSupport } from './registry/support-session.mjs'

const start = 1_800_000_000_000
const id = 'session'
const operator = { id: 'operator', kind: 'operator', organizationId: 'org',
  generation: 1, siteIds: new Set(['a']) }
const sample = { observedAt: start, rttMs: 0, lossPermille: 1000, codec: 'riv' }

function setup(t, readQuality) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let wall = start
  let tick = 0
  const support = createSyntheticSupport({
    db, organizationId: 'org', generation: 1, now: () => wall, monotonicNow: () => tick, readQuality,
    sessions: [{
      id, siteId: 'a', operatorId: 'operator', hostId: 'host', userId: 'user', transport: 'direct',
      grant: { id, expiresAt: start + 60_000, operations: ['inspect'] },
    }],
  })
  return {
    support, read: (actor = operator) => support.readSessionQuality(actor, id),
    advance(milliseconds) { wall += milliseconds; tick += milliseconds },
  }
}

test('quality validates DTO values and drops all extra properties', async t => {
  let value = { ...sample, ip: 'private', get screen() { assert.fail('read extra property') } }
  const f = setup(t, () => value)
  assert.deepEqual(await f.read(), sample)
  for (const codec of ['av1', 'h265', 'h264', 'av1High', 'riv']) {
    value = { ...sample, codec, rttMs: 60_000, lossPermille: 0 }
    assert.deepEqual(await f.read(), value)
  }
  for (const patch of [
    { observedAt: -1 }, { observedAt: start + 0.5 }, { observedAt: Number.MAX_SAFE_INTEGER + 1 },
    { rttMs: -1 }, { rttMs: 60_001 }, { rttMs: 0.5 }, { rttMs: '1' }, { rttMs: NaN },
    { lossPermille: -1 }, { lossPermille: 1001 }, { lossPermille: 0.5 }, { lossPermille: Infinity },
    { codec: 'AV1' }, { codec: null },
  ]) {
    value = { ...sample, ...patch }
    await assert.rejects(f.read(), { code: 'quality-unavailable' })
  }
  value = { ...sample, get rttMs() { assert.fail('read accessor') } }
  await assert.rejects(f.read(), { code: 'quality-unavailable' })
  value = undefined
  await assert.rejects(f.read(), { code: 'quality-unavailable' })
})

test('quality accepts age 15 seconds and rejects future and late observations', async t => {
  let observedAt = start + 1
  let delay = 0
  const f = setup(t, async () => {
    f.advance(delay)
    return { ...sample, observedAt }
  })
  await assert.rejects(f.read(), { code: 'quality-outside-window' })
  observedAt = start
  f.advance(15_000)
  assert.deepEqual(await f.read(), sample)
  delay = 1
  await assert.rejects(f.read(), { code: 'quality-outside-window' })
})

test('wrong session scope and pending stop suppress quality', async t => {
  let reads = 0
  let release
  const f = setup(t, () => {
    reads++
    return new Promise(resolve => { release = resolve })
  })
  for (const actor of [
    { ...operator, id: 'other' }, { ...operator, siteIds: new Set(['b']) },
    { ...operator, kind: 'host' }, { ...operator, organizationId: 'other' },
    { ...operator, generation: 2 },
  ]) {
    await assert.rejects(f.read(actor), { code: 'not-found' })
  }
  assert.equal(reads, 0)
  const pending = f.read()
  f.support.requestStop(operator, id)
  release(sample)
  await assert.rejects(pending, { code: 'session-stopping' })
  await assert.rejects(f.read(), { code: 'session-stopping' })
  assert.equal(reads, 1)
})

test('quality source errors are replaced with a fixed error', async t => {
  const f = setup(t, async () => { throw new Error('private source details') })
  await assert.rejects(f.read(), { status: 503, code: 'quality-unavailable', message: 'quality-unavailable' })
})
