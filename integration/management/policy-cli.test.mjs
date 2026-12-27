import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseArgs, readPage } from './policy-cli.mjs'

const args = ['--origin', 'https://console.localhost:9443', '--ca', '/synthetic/ca.pem']
const receivedAt = '2026-01-01T00:00:00.000Z'
const evidence = { version: 1, local: 'allow', effective: 'approval_required',
  receivedAt, different: true }
const row = { id: 'device_A', generation: 1, terminal: evidence, clipboard: null }
const page = (items, total = items.length, nextCursor = null) => ({ total, items, nextCursor })
const response = value => Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), {
  statusCode: 200, headers: { 'content-type': 'application/json' },
})
const invalidResponse = { message: 'invalid-response' }

test('arguments pin policy evidence to local HTTPS and encode filters', () => {
  assert.deepEqual(parseArgs([...args, '--device', row.id, '--cursor', '+/=']), {
    ca: '/synthetic/ca.pem', device: row.id, cursor: '+/=',
    path: '/api/service/v1/policy-evidence?device=device_A&cursor=%2B%2F%3D',
  })
  for (const invalid of [
    ['--origin', 'https://127.0.0.1:9443', ...args.slice(2)],
    [...args, '--token', 'value'], [...args, '--operation-id', 'value'],
    [...args, '--device', 'device A'], [...args, '--cursor', 'x'.repeat(513)],
    [...args, '--ca', '/other.pem'], [...args.slice(0, 3), 'relative.pem'],
  ]) {
    assert.throws(() => parseArgs(invalid), { message: 'invalid-arguments' })
  }
})

test('policy rows allow missing evidence and enforce matching report timestamps', async () => {
  const denied = { ...evidence, local: 'deny', effective: 'deny', different: false }
  for (const valid of [
    row, { ...row, terminal: null }, { ...row, terminal: null, clipboard: denied },
    { ...row, clipboard: denied },
    { ...row, terminal: { ...evidence, effective: 'allow', different: false } },
  ]) {
    const value = page([valid])
    assert.deepEqual(await readPage(response(value), row.id), value)
  }
  for (const invalid of [
    { ...row, generation: 0 }, { ...row, extra: null }, { ...row, clipboard: undefined },
    { ...row, clipboard: { ...denied, receivedAt: '2026-01-01T00:00:00.001Z' } },
  ]) {
    await assert.rejects(readPage(response(page([invalid]))), invalidResponse)
  }
})

test('both modules reject malformed observations and inconsistent differences', async () => {
  for (const changes of [
    { version: 0 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
    { version: '1' }, { local: 'approval_required' }, { local: 'deny', different: true },
    { effective: 'unknown' }, { different: false }, { different: 'true' },
    { receivedAt: '2026-02-30T00:00:00.000Z' }, { receivedAt: '2026-01-01T00:00:00Z' },
    { receivedAt: '2026-01-01T09:00:00.000+09:00' }, { receivedAt: null },
    { different: undefined }, { extra: null },
  ]) {
    for (const module of ['terminal', 'clipboard']) {
      const invalid = { ...row, [module]: { ...evidence, ...changes } }
      await assert.rejects(readPage(response(page([invalid]))), invalidResponse)
    }
  }
})

test('policy pages enforce ordering, uniqueness, continuation and device filtering', async () => {
  const items = Array.from({ length: 21 }, (_, index) => ({
    ...row, id: 'device_' + String(index).padStart(2, '0'),
  }))
  const first = page(items.slice(0, 20), 21, 'next')
  const last = page(items.slice(20), 21)
  assert.deepEqual(await readPage(response(first)), first)
  assert.deepEqual(await readPage(response(last), undefined, 'next'), last)
  assert.deepEqual(await readPage(response(page([])), row.id), page([]))
  for (const invalid of [
    page(items), page(first.items, 21), page([row, row]), page(items.slice(0, 2).reverse()),
    { ...page([row]), extra: null },
  ]) {
    await assert.rejects(readPage(response(invalid)), invalidResponse)
  }
  await assert.rejects(readPage(response(last)), invalidResponse)
  await assert.rejects(readPage(response(first), undefined, 'next'), invalidResponse)
  await assert.rejects(readPage(response(page([row])), 'device_B'), invalidResponse)
  await assert.rejects(readPage(response(first), items[0].id), invalidResponse)
})

test('CLI rejects invalid stdin before loading the CA or opening HTTPS', () => {
  const cli = fileURLToPath(new URL('./policy-cli.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [cli, ...args], {
    input: 'invalid\n', encoding: 'utf8', env: {}, timeout: 5000,
  })
  assert.equal(child.status, 1)
  assert.equal(child.stdout, '')
  assert.equal(child.stderr, 'invalid-stdin\n')
})
