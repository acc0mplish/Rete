import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { parseArgs, readPage } from './inventory-cli.mjs'
import { parseArgs as parsePolicyArgs } from './policy-cli.mjs'
import { parseArgs as parseWatchArgs } from './watch-cli.mjs'

const origin = 'https://console.localhost:9443'
const args = ['--origin', origin, '--ca', '/synthetic/ca.pem']
const statuses = ['suspended', 'never', 'reported']
const invalidArguments = { message: 'invalid-arguments' }
const invalidResponse = { message: 'invalid-response' }
const reported = {
  id: 'device_A', generation: 1, os: 'linux', version: '1.2.3',
  lastReportAt: '2026-01-01T00:00:00.000Z', reportSuspended: false,
  target: null, versionState: 'unconfigured',
}
const never = {
  ...reported, os: 'unknown', version: null, lastReportAt: null, versionState: 'unknown',
}

function response(items, total = items.length, nextCursor = null) {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify({ total, items, nextCursor }))]), {
    statusCode: 200, headers: { 'content-type': 'application/json' },
  })
}

test('inventory adds report status only when selected, alongside existing filters', () => {
  const defaults = parseArgs(args)
  assert.equal(Object.hasOwn(defaults, 'reportStatus'), false)
  assert.equal(defaults.path, '/api/service/v1/inventory')
  for (const reportStatus of statuses) {
    const filters = {
      device: reported.id, cursor: 'opaque+/=', versionState: 'unknown',
      feature: 'terminal', featureStatus: 'unknown', reportStatus,
    }
    const parsed = parseArgs([...args, '--device', filters.device, '--cursor', filters.cursor,
      '--version-state', filters.versionState, '--feature', filters.feature,
      '--feature-status', filters.featureStatus, '--report-status', reportStatus])
    const { ca, path, ...selected } = parsed
    assert.equal(ca, args[3])
    assert.deepEqual(selected, filters)
    const url = new URL(path, origin)
    assert.equal(url.pathname, '/api/service/v1/inventory')
    assert.deepEqual(Object.fromEntries(url.searchParams), filters)
  }
})

test('inventory rejects missing, empty, invalid and duplicate report status options', () => {
  for (const extra of [
    ['--report-status'], ['--report-status', ''], ['--report-status', 'Never'],
    ['--report-status', 'online'], ['--report-status', 'never '],
    ['--report-status', 'never', '--report-status', 'never'],
  ]) {
    assert.throws(() => parseArgs([...args, ...extra]), invalidArguments)
  }
})

test('other service commands reject report status options', () => {
  for (const parse of [parsePolicyArgs, parseWatchArgs]) {
    for (const status of statuses) {
      assert.throws(() => parse([...args, '--report-status', status]), invalidArguments)
    }
  }
})

test('inventory enforces report status even when suspension and prior reports coexist', async () => {
  const examples = [
    ['never', never],
    ['reported', reported],
    ['suspended', { ...never, reportSuspended: true }],
    ['suspended', { ...reported, reportSuspended: true }],
  ]
  for (const [matching, row] of examples) {
    assert.deepEqual((await readPage(response([row]))).items, [row])
    for (const status of statuses) {
      const result = readPage(response([row]), undefined, undefined, undefined,
        undefined, undefined, status)
      if (status === matching) {
        assert.deepEqual((await result).items, [row])
      } else {
        await assert.rejects(result, invalidResponse)
      }
    }
  }
})

test('inventory validates report status on empty and continuation pages', async () => {
  const read = (stream, status, cursor) =>
    readPage(stream, undefined, cursor, undefined, undefined, undefined, status)
  assert.deepEqual(await read(response([]), 'never'), { total: 0, items: [], nextCursor: null })
  const row = { ...never, id: 'device_20' }
  assert.deepEqual(await read(response([row], 21), 'never', 'opaque+/='),
    { total: 21, items: [row], nextCursor: null })
  await assert.rejects(read(response([{ ...row, reportSuspended: true }], 21),
    'never', 'opaque+/='), invalidResponse)
  await assert.rejects(read(response([]), 'online'), invalidResponse)
})
