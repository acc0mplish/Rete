import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseArgs as parseInventoryArgs, serializePage } from './inventory-cli.mjs'
import { parseArgs as parsePolicyArgs } from './policy-cli.mjs'
import { parseArgs, readPage } from './watch-cli.mjs'

const origin = 'https://console.localhost:9443'
const args = ['--origin', origin, '--ca', '/synthetic/ca.pem']
const token = 'a'.repeat(64)
const operationId = index => 'abcdef00-0000-4000-8000-' + String(index).padStart(12, '0')
const row = {
  id: 'device_A', generation: 1, operationId: operationId(1), state: 'waiting',
  startedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:15:00.000Z',
  finishedAt: null, sequence: null,
}
const page = (items, total = items.length, nextCursor = null) => ({ total, items, nextCursor })
const response = (value, statusCode = 200, headers = {}) => Object.assign(
  Readable.from([Buffer.from(JSON.stringify(value))]),
  { statusCode, headers: { 'content-type': 'application/json', ...headers } },
)
const invalidResponse = { message: 'invalid-response' }

test('arguments pin the target and encode conjunctive filters', () => {
  const cursor = '+/=?&'
  assert.deepEqual(parseArgs([...args, '--device', row.id, '--operation-id', row.operationId,
    '--cursor', cursor]), {
    ca: '/synthetic/ca.pem', device: row.id, operationId: row.operationId, cursor,
    path: '/api/service/v1/report-watches?device=device_A&operationId=' +
      row.operationId + '&cursor=%2B%2F%3D%3F%26',
  })
  for (const invalid of [
    ['--origin', 'https://127.0.0.1:9443', '--ca', '/synthetic/ca.pem'],
    ['--origin', origin, '--ca', 'relative.pem'],
    [...args, '--operation-id', row.operationId.toUpperCase()],
    [...args, '--operation-id', row.operationId.replace('-4000-', '-5000-')],
    [...args, '--operation-id', row.operationId.replace('-8000-', '-7000-')],
    [...args, '--operation-id', row.operationId + '\n'],
    [...args, '--operation-id', row.operationId, '--operation-id', row.operationId],
    [...args, '--cursor', 'x'.repeat(513)], [...args, '--device', 'device A'],
    [...args, '--token', token],
    [...args, '--state'],
    [...args, '--state', ''],
    [...args, '--state', 'waiting', '--state', 'received'],
    ...['WAITING', 'waiting\n', 'suspended', 'busy', 'unknown'].map(state => [...args, '--state', state]),
  ]) {
    assert.throws(() => parseArgs(invalid), { message: 'invalid-arguments' })
  }
})

test('state is encoded with existing filters and scoped to the watch CLI', () => {
  for (const state of ['waiting', 'received', 'expired', 'interrupted', 'cancelled', 'attention']) {
    const parsed = parseArgs([...args, '--device', row.id, '--operation-id', row.operationId,
      '--cursor', '+/=?&', '--state', state])
    assert.equal(parsed.state, state)
    assert.equal(parsed.path, '/api/service/v1/report-watches?device=device_A&operationId=' +
      row.operationId + '&cursor=%2B%2F%3D%3F%26&state=' + state)
  }
  for (const parse of [parseInventoryArgs, parsePolicyArgs]) {
    assert.throws(() => parse([...args, '--state', 'waiting']), { message: 'invalid-arguments' })
  }
})

test('same-device history supports 20+1, preserving server row order', async () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    ...row, operationId: operationId(index + 2),
  }))
  const first = page(items, 21, 'next')
  const last = page([row], 21)
  assert.deepEqual(await readPage(response(first), { device: row.id }), first)
  assert.deepEqual(await readPage(response(last), { device: row.id, cursor: 'next' }), last)
  const filters = { device: row.id, state: 'waiting' }
  assert.deepEqual(await readPage(response(first), filters), first)
  assert.deepEqual(await readPage(response(last), { ...filters, cursor: 'next' }), last)
  const expired = { ...row, state: 'expired', finishedAt: row.expiresAt }
  await assert.rejects(readPage(response(page([expired], 21)), { ...filters, cursor: 'next' }), invalidResponse)
  for (const invalid of [
    page(items, 21), page([...items, row], 21), page([row, row]),
    page([row, { ...row, id: 'device_B' }]),
  ]) {
    await assert.rejects(readPage(response(invalid)), invalidResponse)
  }
  await assert.rejects(readPage(response(page([row])), { device: 'device_B' }), invalidResponse)
  await assert.rejects(readPage(response(page([row], 22)), { cursor: 'next' }), invalidResponse)
})

test('state validation matches exact values and attention accepts only follow-up states', async () => {
  const expired = { ...row, state: 'expired', finishedAt: row.expiresAt }
  const interrupted = { ...row, state: 'interrupted', operationId: operationId(2), finishedAt: row.startedAt }
  const cancelled = { ...row, state: 'cancelled', operationId: operationId(3), finishedAt: row.startedAt }
  const received = { ...row, state: 'received', operationId: operationId(4), finishedAt: row.startedAt, sequence: 1 }
  const attention = page([expired, interrupted, cancelled])
  assert.deepEqual(await readPage(response(attention), { state: 'attention', device: row.id }), attention)
  for (const item of [row, expired, interrupted, cancelled, received]) {
    const value = page([item])
    assert.deepEqual(await readPage(response(value), {
      device: item.id, operationId: item.operationId, state: item.state,
    }), value)
    const otherState = item.state === 'waiting' ? 'expired' : 'waiting'
    await assert.rejects(readPage(response(value), { state: otherState }), invalidResponse)
  }
  for (const item of [row, received]) {
    await assert.rejects(readPage(response(page([item])), { state: 'attention' }), invalidResponse)
  }
  const empty = page([])
  assert.deepEqual(await readPage(response(empty), {
    operationId: row.operationId, state: 'attention',
  }), empty)
})

test('operation ID restricts results to an exact singleton or empty page', async () => {
  const filters = { device: row.id, operationId: row.operationId }
  for (const valid of [page([]), page([row])]) {
    assert.deepEqual(await readPage(response(valid), filters), valid)
  }
  for (const invalid of [
    page([{ ...row, operationId: operationId(2) }]),
    page([{ ...row, id: 'device_B' }]),
    page([row, { ...row, operationId: operationId(2) }]),
  ]) {
    await assert.rejects(readPage(response(invalid), filters), invalidResponse)
  }
})

test('watch fields, state, and timestamps follow the report watch contract', async () => {
  const duringWatch = '2026-01-01T00:01:00.000Z'
  const received = { ...row, state: 'received', finishedAt: duringWatch, sequence: 1 }
  for (const valid of [
    row, received, { ...row, state: 'cancelled', finishedAt: duringWatch },
    { ...row, state: 'interrupted', finishedAt: row.startedAt },
    { ...row, state: 'expired', finishedAt: row.expiresAt },
  ]) {
    const value = page([valid])
    assert.deepEqual(await readPage(response(value)), value)
  }
  for (const invalid of [
    { ...row, canCancel: false }, { ...row, generation: 0 }, { ...row, sequence: 1 },
    { ...row, state: 'unknown' }, { ...row, finishedAt: duringWatch },
    { ...row, expiresAt: duringWatch }, { ...row, startedAt: '2026-02-30T00:00:00.000Z' },
    { ...row, startedAt: row.startedAt.replace('.000', '') },
    { ...row, state: 'expired', finishedAt: duringWatch },
    { ...row, state: 'cancelled', finishedAt: null },
    { ...row, state: 'interrupted', finishedAt: '2025-12-31T23:59:59.999Z' },
    { ...received, finishedAt: row.expiresAt }, { ...received, sequence: 0 },
    { ...received, sequence: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(readPage(response(page([invalid]))), invalidResponse)
  }
  await assert.rejects(readPage(response({ ...page([row]), audit: [] })), invalidResponse)
})

test('shared transport rejects unexpected responses and blocks token reflection', async () => {
  const value = page([row])
  for (const invalid of [
    response(value, 302), response(value, 401),
    response(value, 200, { 'content-type': 'text/html' }),
    response(value, 200, { 'content-encoding': 'gzip' }),
    response('x'.repeat(65_536)),
  ]) {
    await assert.rejects(readPage(invalid), invalidResponse)
  }
  const reflected = await readPage(response(page([{ ...row, id: token }])))
  assert.throws(() => serializePage(reflected, token), invalidResponse)
})

test('CLI rejects invalid stdin with a fixed stderr code and empty stdout', () => {
  const cli = fileURLToPath(new URL('./watch-cli.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [cli, ...args], {
    input: token + '\nextra', encoding: 'utf8', env: {}, timeout: 5000,
  })
  assert.equal(child.status, 1)
  assert.equal(child.stdout, '')
  assert.equal(child.stderr, 'invalid-stdin\n')
})
