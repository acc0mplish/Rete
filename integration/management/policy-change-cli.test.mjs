import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { parseArgs as parseInventoryArgs } from './inventory-cli.mjs'
import { parseArgs, readPage } from './policy-cli.mjs'
import { parseArgs as parseWatchArgs } from './watch-cli.mjs'

const args = ['--origin', 'https://console.localhost:9443', '--ca', '/synthetic/ca.pem']
const modules = [['terminal', 'terminal'], ['clipboard.text-image', 'clipboard']]
const changes = ['lower', 'changed', 'incomparable']
const evidence = {
  version: 1, local: 'allow', effective: 'deny',
  receivedAt: '2026-01-01T00:00:00.000Z', different: true,
}
const row = { id: 'device_A', generation: 1, terminal: evidence, clipboard: evidence }
const page = items => ({ total: items.length, items, nextCursor: null })
const response = value => Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), {
  statusCode: 200, headers: { 'content-type': 'application/json' },
})
const invalidArguments = { message: 'invalid-arguments' }
const invalidResponse = { message: 'invalid-response' }

test('policy change arguments select each module and condition with device and cursor', () => {
  for (const [module] of modules) {
    for (const change of changes) {
      const parsed = parseArgs([...args, '--change', change, '--module', module,
        '--device', row.id, '--cursor', '+/='])
      assert.equal(parsed.module, module)
      assert.equal(parsed.change, change)
      assert.equal(parsed.comparison, undefined)
      assert.equal(parsed.device, row.id)
      assert.equal(parsed.cursor, '+/=')
      assert.equal(parsed.path.split('?')[0], '/api/service/v1/policy-evidence')
      assert.deepEqual(Object.fromEntries(new URLSearchParams(parsed.path.split('?')[1])), {
        device: row.id, cursor: '+/=', module, change,
      })
    }
  }
})

test('policy change arguments reject missing, invalid, repeated and mixed filters', () => {
  for (const filters of [
    ['--change', 'lower'], ['--module', 'terminal'],
    ['--module', 'clipboard', '--change', 'lower'],
    ['--module', 'terminal', '--change', 'different'],
    ['--module', 'terminal', '--change'],
    ['--module', 'terminal', '--change', 'lower', '--change', 'changed'],
    ['--module', 'terminal', '--change', 'lower', '--comparison', 'different'],
  ]) {
    assert.throws(() => parseArgs([...args, ...filters]), invalidArguments)
  }
})

test('policy change pages validate the selected module observation and exact label', async () => {
  for (const [module, field] of modules) {
    for (const change of changes) {
      const selected = { ...row, change: module + ':' + change }
      const value = page([selected])
      assert.deepEqual(await readPage(response(value), row.id, undefined, module, undefined, change), value)

      const missing = page([{ ...selected, [field]: null }])
      const readMissing = readPage(response(missing), row.id, undefined, module, undefined, change)
      if (change === 'incomparable') {
        assert.deepEqual(await readMissing, missing)
      } else {
        await assert.rejects(readMissing, invalidResponse)
      }
    }
  }

  const items = Array.from({ length: 21 }, (_, index) => ({
    ...row, id: 'device_' + String(index).padStart(2, '0'), change: 'terminal:lower',
  }))
  const first = { total: 21, items: items.slice(0, 20), nextCursor: 'next' }
  const last = { total: 21, items: items.slice(20), nextCursor: null }
  assert.deepEqual(await readPage(response(first), undefined, undefined, 'terminal', undefined, 'lower'), first)
  assert.deepEqual(await readPage(response(last), undefined, 'next', 'terminal', undefined, 'lower'), last)
  assert.deepEqual(await readPage(response(page([])), row.id, undefined, 'terminal', undefined, 'lower'), page([]))
})

test('policy change pages reject an entire response when any row mixes contracts', async () => {
  const selected = { ...row, change: 'terminal:lower' }
  const second = { ...selected, id: 'device_B' }
  for (const mixed of [
    { ...second, change: undefined },
    { ...second, change: null },
    { ...second, change: 'terminal:changed' },
    { ...second, change: 'clipboard.text-image:lower' },
    { ...second, change: 'terminal:lower ' },
    { ...second, change: ['terminal:lower'] },
    { ...second, previous: evidence },
    { ...second, terminal: { ...evidence, different: false } },
  ]) {
    await assert.rejects(
      readPage(response(page([selected, mixed])), undefined, undefined, 'terminal', undefined, 'lower'),
      invalidResponse,
    )
  }
  await assert.rejects(
    readPage(response(page([selected])), 'device_B', undefined, 'terminal', undefined, 'lower'),
    invalidResponse,
  )
})

test('legacy policy requests and other service commands keep change filters separate', async () => {
  const base = parseArgs(args)
  assert.equal(base.path, '/api/service/v1/policy-evidence')
  assert.equal(base.change, undefined)
  const comparison = parseArgs([...args, '--module', 'terminal', '--comparison', 'different'])
  assert.equal(comparison.path, '/api/service/v1/policy-evidence?module=terminal&comparison=different')
  assert.equal(comparison.change, undefined)

  const value = page([row])
  assert.deepEqual(await readPage(response(value)), value)
  assert.deepEqual(await readPage(response(value), undefined, undefined, 'terminal', 'different'), value)

  const tagged = page([{ ...row, change: 'terminal:lower' }])
  await assert.rejects(readPage(response(tagged)), invalidResponse)
  await assert.rejects(readPage(response(tagged), undefined, undefined, 'terminal', 'different'), invalidResponse)

  for (const parseOtherArgs of [parseInventoryArgs, parseWatchArgs]) {
    assert.doesNotThrow(() => parseOtherArgs(args))
    assert.throws(() => parseOtherArgs([...args, '--change', 'lower']), invalidArguments)
  }
})
