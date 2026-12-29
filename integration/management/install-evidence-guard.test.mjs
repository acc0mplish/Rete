import assert from 'node:assert/strict'
import test from 'node:test'
import { createInstallPreflightRunner } from './install-preflight.mjs'

const identity = { id: 'pc1', generation: 1, os: 'linux' }
const peer = { ...identity, id: 'pc2' }

function fixture() {
  const start = Date.now() - 5000
  const time = step => new Date(start + step * 1000).toISOString()
  const report = step => ({
    ...identity, status: 'enough',
    preflight: {
      requiredMiB: 1, arch: 'x64', session: 'x11', capture: 'available', input: 'available',
      space: 'enough', receivedAt: time(step),
    },
  })
  const other = { ...report(1), id: peer.id }
  let items
  const run = createInstallPreflightRunner({
    targets: [identity, peer].map(target => ({ ...target, requiredMiB: 1 })),
    scopeRevision: 'scope',
    readScopedSnapshot: () => ({ scopeRevision: 'scope', items: items() }),
  })
  const check = (row, final = row) => {
    let reads = 0
    items = () => {
      const current = ++reads === 1 ? row : final
      return current ? [current, other] : [other]
    }
    return run()
  }
  return { time, report, check }
}

for (const recheck of [false, true]) {
  test(`row disappearing on ${recheck ? 'final' : 'initial'} read revokes only that admission`, async () => {
    const { report, check } = fixture()
    assert.deepEqual((await check(report(1))).eligibleIds, ['pc1', 'pc2'])
    assert.deepEqual(await check(recheck ? report(1) : null, null), {
      status: 'stale', items: [], eligibleIds: [],
    })
    assert.deepEqual((await check(report(1))).eligibleIds, ['pc2'])
    assert.deepEqual((await check(report(2))).eligibleIds, ['pc1', 'pc2'])
  })
}

for (const failure of ['absent', 'missing', 'older', 'stale', 'conflict']) {
  test(`final ${failure} revokes the newer initial receipt without revoking its peer`, async () => {
    const { time, report, check } = fixture()
    const final = {
      absent: null,
      missing: { ...identity, status: 'missing', preflight: null },
      older: { ...identity, status: 'missing', versionEvidence: { receivedAt: time(1) } },
      stale: { ...identity, status: 'stale', preflight: null },
      conflict: { ...report(2), optionalDriver: 'missing' },
    }[failure]
    assert.deepEqual((await check(report(1))).eligibleIds, ['pc1', 'pc2'])
    assert.deepEqual(await check(report(2), final), { status: 'stale', items: [], eligibleIds: [] })
    const replay = await check(report(2))
    assert.deepEqual(replay.eligibleIds, ['pc2'])
    assert.equal(replay.items[0].evidence, null)
    assert.deepEqual((await check(report(3))).eligibleIds, ['pc1', 'pc2'])
  })
}

test('invalid or missing evidence retains the latest trustworthy receipt', async () => {
  const { time, report, check } = fixture()
  const missing = { ...identity, status: 'missing' }
  assert.deepEqual((await check(report(1))).eligibleIds, ['pc1', 'pc2'])
  for (const row of [
    { ...report(3), status: 'insufficient' },
    { ...missing, versionEvidence: { receivedAt: 'invalid' } },
    report(2), report(3),
    { ...missing, versionEvidence: { receivedAt: time(4) } },
    report(4),
  ]) {
    const result = await check(row)
    assert.deepEqual(result.eligibleIds, ['pc2'])
    assert.equal(result.items[0].evidence, null)
  }
  assert.deepEqual((await check(report(5))).eligibleIds, ['pc1', 'pc2'])
})
