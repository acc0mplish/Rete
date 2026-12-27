import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import * as inventory from './inventory-cli.mjs'
import * as policy from './policy-cli.mjs'
import * as watch from './watch-cli.mjs'

const origin = 'https://console.localhost:9443'
const ca = '/synthetic/ca.pem'
const args = ['--origin', origin, '--ca', ca]
const device = 'device_A'
const cursor = '--+/=&?'
const reportedAt = '2026-01-01T00:00:00.000Z'
const versionStates = ['below', 'met', 'unknown', 'unconfigured']
const modules = ['terminal', 'clipboard.text-image']
const comparisons = ['different', 'same', 'unknown']
const invalidArguments = { message: 'invalid-arguments' }
const invalidResponse = { message: 'invalid-response' }
const page = (items, total = items.length, nextCursor = null) => ({ total, items, nextCursor })
const response = value => Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), {
  statusCode: 200, headers: { 'content-type': 'application/json' },
})

function assertQuery(parsed, pathname, query) {
  const { path, ...options } = parsed
  assert.deepEqual(options, { ca, device, cursor, ...query })
  const url = new URL(path, origin)
  assert.equal(url.origin, origin)
  assert.equal(url.pathname, pathname)
  assert.equal(url.hash, '')
  assert.deepEqual([...url.searchParams].sort(), Object.entries({ device, cursor, ...query }).sort())
}

test('inventory combines each version state with device and opaque cursor', () => {
  for (const versionState of versionStates) {
    const parsed = inventory.parseArgs(['--version-state', versionState, ...args,
      '--cursor', cursor, '--device', device])
    assertQuery(parsed, '/api/service/v1/inventory', { versionState })
  }
})

test('policy combines each module and comparison with device and opaque cursor', () => {
  for (const module of modules) {
    for (const comparison of comparisons) {
      const parsed = policy.parseArgs(['--comparison', comparison, '--device', device,
        ...args, '--module', module, '--cursor', cursor])
      assertQuery(parsed, '/api/service/v1/policy-evidence', { module, comparison })
    }
  }
})

test('filter options reject missing, empty, invalid, and repeated values', () => {
  for (const extra of [
    ['--version-state'], ['--version-state', ''], ['--version-state', 'Below'],
    ['--version-state', 'below', '--version-state', 'below'],
  ]) {
    assert.throws(() => inventory.parseArgs([...args, ...extra]), invalidArguments)
  }
  for (const extra of [
    ['--module', 'terminal'], ['--comparison', 'same'],
    ['--module', 'terminal', '--comparison'], ['--comparison', 'same', '--module'],
    ...['', 'clipboard'].map(value => ['--module', value, '--comparison', 'same']),
    ...['', 'equal'].map(value => ['--module', 'terminal', '--comparison', value]),
    ['--module', 'terminal', '--comparison', 'same', '--module', 'terminal'],
    ['--module', 'terminal', '--comparison', 'same', '--comparison', 'same'],
  ]) {
    assert.throws(() => policy.parseArgs([...args, ...extra]), invalidArguments)
  }
})

test('each service command rejects the other commands’ filter options', () => {
  const operation = ['--operation-id', 'abcdef00-0000-4000-8000-000000000001']
  const version = ['--version-state', 'below']
  const comparison = ['--module', 'terminal', '--comparison', 'same']
  for (const [cli, foreign] of [
    [inventory, [operation, comparison]],
    [policy, [operation, version]],
    [watch, [version, comparison]],
  ]) {
    for (const flags of foreign) {
      assert.throws(() => cli.parseArgs([...args, ...flags]), invalidArguments)
    }
  }
})

function inventoryRow(versionState) {
  const unreported = versionState === 'unknown'
  return {
    id: device, generation: 1, os: unreported ? 'unknown' : 'linux',
    version: unreported ? null : '1.2.3', lastReportAt: unreported ? null : reportedAt,
    reportSuspended: false, target: { below: '1.2.4', met: '1.2.3' }[versionState] ?? null,
    versionState,
  }
}

function policyRow(module, comparison) {
  const evidence = state => state === 'unknown' ? null : {
    version: 1, local: 'allow', effective: state === 'same' ? 'allow' : 'deny',
    receivedAt: reportedAt, different: state === 'different',
  }
  const other = comparison === 'same' ? 'different' : 'same'
  return {
    id: device, generation: 1,
    terminal: evidence(module === 'terminal' ? comparison : other),
    clipboard: evidence(module === 'clipboard.text-image' ? comparison : other),
  }
}

test('inventory validates filtered rows and accepts an empty device result', async () => {
  const empty = page([])
  for (const state of versionStates) {
    const matching = page([inventoryRow(state)])
    assert.deepEqual(await inventory.readPage(response(matching), device, undefined, state), matching)
    assert.deepEqual(await inventory.readPage(response(empty), device, undefined, state), empty)
    for (const other of versionStates.filter(value => value !== state)) {
      await assert.rejects(
        inventory.readPage(response(page([inventoryRow(other)])), device, undefined, state),
        invalidResponse,
      )
    }
  }
})

test('policy validates the selected module and accepts an empty device result', async () => {
  const empty = page([])
  for (const module of modules) {
    for (const comparison of comparisons) {
      const read = value => policy.readPage(response(value), device, undefined, module, comparison)
      const matching = page([policyRow(module, comparison)])
      assert.deepEqual(await read(matching), matching)
      assert.deepEqual(await read(empty), empty)
      for (const other of comparisons.filter(value => value !== comparison)) {
        await assert.rejects(read(page([policyRow(module, other)])), invalidResponse)
      }
    }
  }
})

test('filtered pages keep 20+1 pagination and validate every row on continuations', async () => {
  for (const [cli, filter, matching, mismatching] of [
    [inventory, ['below'], inventoryRow('below'), inventoryRow('met')],
    [policy, ['clipboard.text-image', 'unknown'],
      policyRow('clipboard.text-image', 'unknown'), policyRow('clipboard.text-image', 'same')],
  ]) {
    const items = Array.from({ length: 21 }, (_, index) => ({
      ...matching, id: 'device_' + String(index).padStart(2, '0'),
    }))
    const read = (value, after) => cli.readPage(response(value), undefined, after, ...filter)
    const first = page(items.slice(0, 20), 21, cursor)
    const last = page(items.slice(20), 21)
    assert.deepEqual(await read(first), first)
    assert.deepEqual(await read(last, cursor), last)
    await assert.rejects(read(last), invalidResponse)
    await assert.rejects(read(first, cursor), invalidResponse)
    await assert.rejects(read(page([...items.slice(0, 19),
      { ...mismatching, id: items[19].id }], 21, cursor)), invalidResponse)
    await assert.rejects(read(page([{ ...mismatching, id: items[20].id }], 21), cursor),
      invalidResponse)
  }
})
