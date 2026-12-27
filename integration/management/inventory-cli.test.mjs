import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseArgs, readPage, readToken, serializePage } from './inventory-cli.mjs'

const origin = 'https://console.localhost:9443'
const args = ['--origin', origin, '--ca', '/synthetic/ca.pem']
const token = 'a'.repeat(64)
const bytes = value => Readable.from([Buffer.from(value)])
const row = {
  id: 'device_A', generation: 1, os: 'linux', version: '1.2.3',
  lastReportAt: '2026-01-01T00:00:00.000Z', reportSuspended: false,
  target: '1.2.4', versionState: 'below',
}
const page = { total: 1, items: [row], nextCursor: null }

function response(body, statusCode = 200, contentType = 'application/json') {
  return Object.assign(bytes(body), { statusCode, headers: { 'content-type': contentType } })
}

test('arguments pin the origin and encode opaque query values', () => {
  assert.deepEqual(parseArgs([...args, '--device', 'device_A', '--cursor', '--+/=&?']), {
    ca: '/synthetic/ca.pem', device: 'device_A', cursor: '--+/=&?',
    path: '/api/service/v1/inventory?device=device_A&cursor=--%2B%2F%3D%26%3F',
  })
  for (const invalid of [
    [], ['--origin', origin, '--ca', 'relative.pem'],
    ...['http://console.localhost:9443', 'https://console.localhost:9444',
      'https://127.0.0.1:9443', origin + '/path', origin + '?q=x',
      'https://fixture@console.localhost:9443'].map(value =>
      ['--origin', value, '--ca', '/synthetic/ca.pem']),
    [...args, '--device', 'device\n'], [...args, '--cursor', 'x'.repeat(513)],
    [...args, '--cursor'], [...args, '--origin', origin], [...args, '--token', token],
  ]) {
    assert.throws(() => parseArgs(invalid), { message: 'invalid-arguments' })
  }
})

test('stdin accepts one bounded lowercase hex line', async () => {
  assert.ok(await readToken(bytes(token)) === token)
  const terminated = Readable.from([Buffer.from(token), Buffer.from('\n')])
  assert.ok(await readToken(terminated) === token)
  for (const invalid of ['', token.toUpperCase(), ' ' + token, token + '\r\n',
    token + '\n\n', token + '\n' + token, 'é'.repeat(32)]) {
    await assert.rejects(readToken(bytes(invalid)), { message: 'invalid-stdin' })
  }
  await assert.rejects(readToken(Object.assign(bytes(token), { isTTY: true })),
    { message: 'invalid-stdin' })
})

test('a valid page supports reported and unreported devices', async () => {
  assert.deepEqual(await readPage(response(JSON.stringify(page)), row.id), page)
  const unreported = {
    ...row, os: 'unknown', version: null, lastReportAt: null, target: null, versionState: 'unknown',
  }
  const first = {
    total: 21, nextCursor: 'opaque+/=', items: Array.from({ length: 20 },
      (_, index) => ({ ...unreported, id: `device_${String(index).padStart(2, '0')}` })),
  }
  assert.deepEqual(await readPage(response(JSON.stringify(first))), first)
})

function inventory(total, count, nextCursor = null, offset = 0) {
  const items = Array.from({ length: count }, (_, i) =>
    ({ ...row, id: `device_${String(offset + i).padStart(3, '0')}` }))
  return { total, items, nextCursor }
}

test('serialization blocks token reflection anywhere before stdout', async () => {
  const reflected = inventory(21, 20, `prefix-${token}-suffix`)
  const parsed = await readPage(response(JSON.stringify(reflected)))
  for (const unsafe of [parsed, { ...page, items: [{ ...row, id: token }] }]) {
    assert.throws(() => serializePage(unsafe, token), { message: 'invalid-response' })
  }
  assert.equal(serializePage(page, token), JSON.stringify(page) + '\n')
})

test('first and device pages require exact counts and cursor presence', async () => {
  for (const invalid of [inventory(1, 0), inventory(20, 19), inventory(21, 20),
    inventory(20, 20, 'extra'), inventory(21, 19, 'short')]) {
    await assert.rejects(readPage(response(JSON.stringify(invalid))), { message: 'invalid-response' })
  }
  const empty = inventory(0, 0)
  assert.deepEqual(await readPage(response(JSON.stringify(empty)), row.id), empty)
  await assert.rejects(readPage(response(JSON.stringify(inventory(1, 0))), row.id),
    { message: 'invalid-response' })
})

test('opaque continuations allow full intermediate pages and exact final remainders', async () => {
  const cursor = '--+/=&?'
  const read = value => readPage(response(JSON.stringify(value)), undefined, cursor)
  for (const valid of [inventory(21, 1, null, 20), inventory(40, 20, null, 20),
    inventory(61, 20, 'next', 20), inventory(61, 20, 'last', 40), inventory(61, 1, null, 60)]) {
    assert.deepEqual(await read(valid), valid)
  }
  for (const invalid of [inventory(40, 0), inventory(20, 20), inventory(21, 2),
    inventory(40, 20, 'extra'), inventory(41, 20), inventory(41, 1, 'short'),
    inventory(61, 2), inventory(61, 20, cursor)]) {
    await assert.rejects(read(invalid), { message: 'invalid-response' })
  }
})

test('malformed responses and fields outside the DTO fail closed', async () => {
  for (const invalid of [
    { ...page, debug: 'synthetic' }, { ...page, total: 0 },
    { ...page, nextCursor: 'unexpected' }, { ...page, total: 2, items: [row, row] },
    ...[{ name: 'synthetic' }, { generation: 0 }, { os: 'unknown' },
      { lastReportAt: '2026-02-30T00:00:00.000Z' }, { version: 'fixture' },
      { reportSuspended: 'false' }, { versionState: 'met' }]
      .map(extra => ({ ...page, items: [{ ...row, ...extra }] })),
  ]) {
    await assert.rejects(readPage(response(JSON.stringify(invalid))), { message: 'invalid-response' })
  }
  for (const invalid of [
    response('{'), response(Buffer.from([0xff])), response('x'.repeat(65537)),
    response(JSON.stringify(page), 302), response(JSON.stringify(page), 401),
    response(JSON.stringify(page), 200, 'text/html'),
  ]) {
    await assert.rejects(readPage(invalid), { message: 'invalid-response' })
  }
  await assert.rejects(readPage(response(JSON.stringify(page)), 'other-device'),
    { message: 'invalid-response' })
})

test('CLI failures return only a fixed stderr code and no stdout', () => {
  const cli = fileURLToPath(new URL('./inventory-cli.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [cli, ...args], {
    input: token + '\nextra', encoding: 'utf8', env: {}, timeout: 5000,
  })
  assert.equal(child.status, 1)
  assert.equal(child.stdout, '')
  assert.equal(child.stderr, 'invalid-stdin\n')
})
