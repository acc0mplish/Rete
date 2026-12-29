import assert from 'node:assert/strict'
import test from 'node:test'
import { createInstallPreflightRunner } from './install-preflight.mjs'

test('undated missing preflight revokes an admitted report until a newer receipt', async () => {
  const identity = { id: 'pc1', generation: 1, os: 'linux' }
  const at = Date.now() - 2000
  const good = {
    ...identity, status: 'enough',
    preflight: {
      requiredMiB: 1, arch: 'x64', session: 'x11', capture: 'available', input: 'available',
      space: 'enough', receivedAt: new Date(at).toISOString(),
    },
  }
  let row = good
  const run = createInstallPreflightRunner({
    targets: [{ ...identity, requiredMiB: 1 }], scopeRevision: 'scope',
    readScopedSnapshot: () => ({ scopeRevision: 'scope', items: [row] }),
  })
  assert.deepEqual((await run()).eligibleIds, ['pc1'])
  row = { ...identity, status: 'missing', preflight: null }
  const missing = await run()
  assert.deepEqual(missing.eligibleIds, [])
  assert.equal(missing.items[0].evidence, null)
  row = good
  const replay = await run()
  assert.deepEqual(replay.eligibleIds, [])
  assert.equal(replay.items[0].evidence, null)
  row = { ...good, preflight: { ...good.preflight, receivedAt: new Date(at + 1000).toISOString() } }
  assert.deepEqual((await run()).eligibleIds, ['pc1'])
})

test('remote evidence cannot change at a committed receipt, even through returned objects', async () => {
  const scopeRevision = 'scope'
  const at = Date.now() - 2000
  const target = { id: 'pc1', generation: 1, os: 'linux', requiredMiB: 1 }
  const row = {
    id: target.id, os: target.os, generation: target.generation, status: 'insufficient',
    preflight: {
      requiredMiB: 1, arch: 'x64', session: 'x11', capture: 'available', input: 'available',
      space: 'insufficient', receivedAt: new Date(at).toISOString(),
    },
  }
  const run = createInstallPreflightRunner({
    targets: [target], scopeRevision, readScopedSnapshot: () => ({ scopeRevision, items: [row] }),
  })
  const first = await run()
  assert.equal(first.items[0].status, 'blocked')
  first.items[0].evidence.space = 'enough'
  assert.equal((await run()).items[0].status, 'blocked')
  row.status = row.preflight.space = 'enough'
  const conflict = await run()
  assert.deepEqual(conflict.eligibleIds, [])
  assert.equal(conflict.items[0].evidence, null)
  assert.deepEqual(conflict.items[0].reasons, ['measure-install-space', 'refresh-preflight-report'])
  row.preflight.receivedAt = new Date(at + 1000).toISOString()
  assert.deepEqual((await run()).eligibleIds, ['pc1'])
  row.preflight.capture = 'blocked'
  assert.equal((await run()).items[0].evidence, null)
  row.preflight.capture = 'available'
  assert.deepEqual((await run()).eligibleIds, [])
  row.preflight.receivedAt = new Date(at + 2000).toISOString()
  assert.deepEqual((await run()).eligibleIds, ['pc1'])
})

test('missing preflight advances the receipt and rejected reports cannot restore actions', async () => {
  const target = { id: 'pc1', generation: 1, os: 'linux', requiredMiB: 1 }
  const start = Date.now() - 5000
  const time = step => new Date(start + step * 1000).toISOString()
  const report = (step, space = 'enough') => ({
    ...target, status: space,
    preflight: {
      requiredMiB: 1, arch: 'x64', session: 'x11', capture: 'available', input: 'available',
      space, receivedAt: time(step),
    },
  })
  let row = report(1, 'insufficient')
  const run = createInstallPreflightRunner({
    targets: [target], scopeRevision: 'scope',
    readScopedSnapshot: () => ({ scopeRevision: 'scope', items: [row] }),
  })
  const reject = async next => {
    row = next
    const result = await run()
    assert.deepEqual(result.eligibleIds, [])
    assert.equal(result.items[0].evidence, null)
    assert.deepEqual(result.items[0].reasons, ['measure-install-space', 'refresh-preflight-report'])
  }
  assert.deepEqual((await run()).items[0].reasons, ['free-install-space'])
  const missing = receivedAt => ({ ...target, status: 'missing', preflight: null, versionEvidence: { receivedAt } })
  await reject(missing(time(3)))
  await reject(report(2))
  await reject(report(1, 'insufficient'))
  await reject(report(3))
  await reject(missing('invalid'))
  await reject(missing(time(3600)))
  row = report(4)
  assert.deepEqual((await run()).eligibleIds, ['pc1'])
  await reject(missing(time(4)))
  await reject(report(4))
  row = { ...report(5), generation: 2 }
  assert.equal((await run()).status, 'stale')
  row = report(5)
  assert.deepEqual(await run(), { status: 'stale', items: [], eligibleIds: [] })
})
