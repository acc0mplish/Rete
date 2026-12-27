import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { parseArgs, readPage } from './inventory-cli.mjs'
import { parseArgs as parsePolicyArgs } from './policy-cli.mjs'
import { parseArgs as parseWatchArgs } from './watch-cli.mjs'

const origin = 'https://console.localhost:9443'
const args = ['--origin', origin, '--ca', '/synthetic/ca.pem']
const feature = 'core.host'
const featureStatus = 'not-applicable'
const flags = ['--feature', feature, '--feature-status', featureStatus]
const row = {
  id: 'device_A', generation: 1, os: 'linux', version: '1.2.3',
  lastReportAt: '2026-01-01T00:00:00.000Z', reportSuspended: true,
  target: '1.2.4', versionState: 'below',
}
const filteredRow = { ...row, featureReport: { id: feature, status: featureStatus } }
const page = (items, total = items.length, nextCursor = null) => ({ total, items, nextCursor })
const response = (value, statusCode = 200) =>
  Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), {
    statusCode, headers: { 'content-type': 'application/json' },
  })
const invalidArguments = { message: 'invalid-arguments' }
const invalidResponse = { message: 'invalid-response' }

test('never reported devices allow only unknown feature status', async () => {
  const pending = { ...row, lastReportAt: null, os: 'unknown', version: null,
    target: null, versionState: 'unknown' }
  const filtered = status => page([{ ...pending, featureReport: { id: 'terminal', status } }])
  const read = status => readPage(response(filtered(status)), undefined, undefined,
    'unknown', 'terminal', status)
  assert.deepEqual(await readPage(response(page([pending]))), page([pending]))
  assert.deepEqual(await read('unknown'), filtered('unknown'))
  await assert.rejects(read('available'), invalidResponse)
})

test('inventory sends feature options only when selected and combines all filters', () => {
  assert.deepEqual(parseArgs(args), {
    ca: args[3], device: undefined, cursor: undefined, path: '/api/service/v1/inventory',
  })
  const cursor = '--+/=&?'
  const parsed = parseArgs([...args, ...flags, '--device', row.id,
    '--cursor', cursor, '--version-state', 'below'])
  const { path, ...options } = parsed
  assert.deepEqual(options, { ca: args[3], device: row.id, cursor,
    versionState: 'below', feature, featureStatus })
  const url = new URL(path, origin)
  assert.equal(url.pathname, '/api/service/v1/inventory')
  assert.deepEqual(Object.fromEntries(url.searchParams),
    { device: row.id, cursor, versionState: 'below', feature, featureStatus })
  for (const id of ['terminal', 'clipboard.text-image', feature]) {
    for (const status of ['available', 'not-included', 'policy-blocked', 'permission-required', 'unknown']) {
      assert.equal(parseArgs([...args, '--feature', id, '--feature-status', status]).featureStatus, status)
    }
  }
})

test('inventory rejects invalid feature pairs and other commands reject both flags', () => {
  for (const extra of [
    flags.slice(0, 2), flags.slice(2), [...flags, '--feature'],
    [...flags, ...flags.slice(0, 2)], [...flags, ...flags.slice(2)],
    ...['', 'host', 'terminal'].map(id => ['--feature', id, '--feature-status', featureStatus]),
    ...['', 'AVAILABLE'].map(status => ['--feature', feature, '--feature-status', status]),
  ]) {
    assert.throws(() => parseArgs([...args, ...extra]), invalidArguments)
  }
  for (const parse of [parsePolicyArgs, parseWatchArgs]) {
    for (const extra of [flags, flags.slice(0, 2), flags.slice(2)]) {
      assert.throws(() => parse([...args, ...extra]), invalidArguments)
    }
  }
})

test('inventory requires exact feature evidence only for filtered rows', async () => {
  const read = (value, statusCode) =>
    readPage(response(value, statusCode), row.id, undefined, 'below', feature, featureStatus)
  const matching = page([filteredRow])
  assert.deepEqual(await read(matching), matching)
  assert.deepEqual(await read(page([])), page([]))
  assert.deepEqual(await readPage(response(page([row]))), page([row]))
  await assert.rejects(readPage(response(matching)), invalidResponse)
  await assert.rejects(readPage(response(page([])), undefined, undefined, undefined, feature),
    invalidResponse)
  await assert.rejects(read(page([]), 403), invalidResponse)
  for (const invalid of [
    row, { ...filteredRow, extra: true }, { ...filteredRow, id: 'other' },
    { ...filteredRow, target: '1.2.3', versionState: 'met' },
    ...[null, [], { id: feature }, { id: 'terminal', status: featureStatus },
      { id: feature, status: 'unknown' }, { id: feature, status: featureStatus, extra: true }]
      .map(featureReport => ({ ...row, featureReport })),
  ]) {
    await assert.rejects(read(page([invalid])), invalidResponse)
  }
})

test('inventory validates feature evidence on both pages after filtering', async () => {
  const cursor = 'opaque+/='
  const items = Array.from({ length: 21 }, (_, index) =>
    ({ ...filteredRow, id: 'device_' + String(index).padStart(2, '0') }))
  const read = (value, after) =>
    readPage(response(value), undefined, after, 'below', feature, featureStatus)
  const first = page(items.slice(0, 20), 21, cursor)
  const next = page(items.slice(20), 21)
  assert.deepEqual(await read(first), first)
  assert.deepEqual(await read(next, cursor), next)
  await assert.rejects(read(next), invalidResponse)
  await assert.rejects(read(page([{ ...items[20], featureReport: { id: feature, status: 'unknown' } }],
    21), cursor), invalidResponse)
})
