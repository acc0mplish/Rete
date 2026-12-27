import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const version = JSON.parse(readFileSync(new URL('../../client/package.json', import.meta.url))).version
const issuer = 'https://localhost:9445'
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer, subject: 'a', sites: ['s1'] }
const viewer = { id: 'viewer', role: 'viewer', label: 'Viewer', issuer, subject: 'v', sites: ['s1'] }
const device = (id, site, cert, generation = 1) => ({
  id, site, fingerprint: cert.repeat(64), generation, name: 'Office',
})

function config(t, devices) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-registry-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  return {
    db: join(directory, 'fleet.sqlite'),
    organization: { id: 'a', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer],
    devices,
  }
}

function report(device, sequence = 1) {
  return { id: device.id, generation: device.generation, sequence, os: 'linux', version }
}

function list(registry, member = admin, params = {}) {
  return registry.list(member, new URLSearchParams(params))
}

test('configured bindings survive restart and rejected reports preserve the last receipt', t => {
  const first = device('pc1', 's1', 'a')
  const settings = config(t, [first])
  let registry = createRegistry(settings)
  t.after(() => registry?.close())
  const initial = registry.detail(admin, first.id).device
  assert.equal(initial.os, 'unknown')
  assert.equal(initial.version, '미보고')
  assert.equal(initial.lastReportAt, null)
  assert.equal(initial.reportState, 'never-reported')
  assert.equal(initial.history.observedAt, null)
  assert.deepEqual(registry.report(first.fingerprint, report(first, 4)), { accepted: true })
  const recorded = registry.detail(admin, first.id).device
  assert.equal(recorded.version, version)
  assert.match(recorded.lastReportAt, /^\d{4}-.*Z$/)
  assert.equal(recorded.reportState, 'normal')

  registry.close()
  registry = null
  registry = createRegistry(settings)
  for (const sequence of [1, 4]) {
    assert.throws(() => registry.report(first.fingerprint, report(first, sequence)), { status: 409 })
  }
  assert.throws(() => registry.report('b'.repeat(64), report(first, 5)), { status: 403 })
  assert.throws(() => registry.report(first.fingerprint, { ...report(first, 5), generation: 2 }), { status: 403 })
  assert.deepEqual(registry.detail(admin, first.id).device, recorded)
  assert.deepEqual(registry.report(first.fingerprint, report(first, 5)), { accepted: true })
})

test('retirement and generation changes preserve certificate history and reset receipt state', t => {
  const first = device('pc1', 's1', 'a')
  const second = device('pc1', 's1', 'b', 2)
  const other = device('pc2', 's1', 'a')
  const settings = config(t, [first])
  let registry = createRegistry(settings)
  registry.report(first.fingerprint, report(first, 14))
  registry.close()

  assert.throws(() => createRegistry({ ...settings, devices: [device('pc1', 's1', 'c')] }), { status: 400 })
  assert.throws(() => createRegistry({ ...settings, devices: [first, other] }), { status: 400 })
  assert.throws(() => createRegistry({ ...settings, organization: { id: 'different' } }), { status: 400 })

  registry = createRegistry({ ...settings, devices: [] })
  assert.equal(list(registry).total, 0)
  assert.throws(() => registry.detail(admin, first.id), { status: 404, code: 'not-found' })
  assert.throws(() => registry.report(first.fingerprint, report(first, 15)), { status: 403 })
  registry.close()

  for (const rejected of [first, other, device('pc1', 's1', 'c'), device('pc1', 's1', 'a', 2)]) {
    assert.throws(() => createRegistry({ ...settings, devices: [rejected] }), { status: 400 })
  }
  registry = createRegistry({ ...settings, devices: [second] })
  assert.equal(registry.detail(admin, second.id).device.lastReportAt, null)
  assert.throws(() => registry.report(first.fingerprint, report(first, 15)), { status: 403 })
  assert.deepEqual(registry.report(second.fingerprint, report(second)), { accepted: true })
  registry.close()

  assert.throws(() => createRegistry(settings), { status: 400 })
  assert.throws(() => createRegistry({ ...settings, devices: [device('pc1', 's1', 'a', 3)] }), { status: 400 })
})

test('scope precedes tallies, status filtering and pagination', t => {
  const a = device('a', 's1', 'a')
  const b = device('b', 's1', 'b')
  const hidden = device('c', 's2', 'c')
  const registry = createRegistry(config(t, [hidden, b, a]))
  t.after(() => registry.close())
  const widened = { ...viewer, role: 'admin', sites: ['s1', 's2'] }
  assert.deepEqual(registry.me(widened), registry.me(viewer))
  assert.throws(() => registry.me({ ...viewer, subject: 'other' }), { status: 403 })
  assert.notEqual(registry.me(admin).scopeRevision, registry.me(viewer).scopeRevision)
  const first = list(registry, viewer, { limit: '1', direction: 'desc' })
  assert.deepEqual(first.items.map(row => row.id), ['a'])
  assert.equal(first.counts['never-reported'], 2)
  assert.equal(first.total, 2)
  assert.equal(first.planned, 0)
  assert.throws(() => registry.detail(viewer, hidden.id), { status: 404, code: 'not-found' })
  assert.throws(() => registry.detail(viewer, 'absent'), { status: 404, code: 'not-found' })
  assert.equal(list(registry, viewer, { site: 's2' }).counts['never-reported'], 0)
  assert.equal(list(registry, viewer, { q: 'unmatched' }).total, 0)
  assert.equal(list(registry, viewer, { group: 'g1' }).total, 0)
  assert.equal(list(registry, viewer, { os: 'unknown' }).total, 2)
  assert.equal(list(registry, viewer, { os: 'linux' }).total, 0)

  registry.report(hidden.fingerprint, report(hidden))
  const next = list(registry, viewer, { limit: '1', direction: 'desc', cursor: first.nextCursor })
  assert.deepEqual(next.items.map(row => row.id), ['b'])
  assert.equal(next.asOf, first.asOf)
  assert.equal(next.nextCursor, null)

  registry.report(a.fingerprint, report(a))
  const filtered = list(registry, viewer, { status: 'normal' })
  assert.equal(filtered.counts['normal'], 1)
  assert.equal(filtered.counts['never-reported'], 1)
  assert.equal(filtered.total, 1)
  assert.deepEqual(filtered.items.map(row => row.id), ['a'])
  assert.equal(list(registry).total, 3)
})

test('version search matches partial releases case-insensitively within member scope', t => {
  const visible = device('pc1', 's1', 'a')
  const hidden = device('pc2', 's2', 'b')
  const registry = createRegistry(config(t, [visible, hidden, device('pc3', 's1', 'c')]))
  t.after(() => registry.close())
  for (const pc of [visible, hidden]) {
    registry.report(pc.fingerprint, { ...report(pc), version: '1.2.3-RC.1' })
  }
  const page = list(registry, viewer, { q: ' 2.3-rc ' })
  assert.deepEqual(page.items.map(row => row.id), [visible.id])
  assert.equal(page.counts.normal, 1)
  assert.equal(page.total, 1)
})

test('Korean and dotted site filters respect configured access', t => {
  const a = device('pc1', '서울', 'a')
  const b = device('pc2', 'east.office', 'b')
  const registry = createRegistry({
    ...config(t, [a, b]),
    sites: [a, b].map(({ site }) => ({ id: site, label: site })),
    members: [{ ...admin, sites: [a.site, b.site] }, { ...viewer, sites: [a.site] }],
  })
  t.after(() => registry.close())
  assert.deepEqual(list(registry, viewer, { site: a.site }).items.map(row => row.id), [a.id])
  assert.deepEqual(list(registry, admin, { site: b.site }).items.map(row => row.id), [b.id])
  const hidden = list(registry, viewer, { site: b.site })
  assert.equal(hidden.total, 0)
  assert.equal(hidden.counts['never-reported'], 0)
  assert.throws(() => list(registry, viewer, { site: '' }), { status: 400, code: 'invalid-query' })
})

test('cursors reject changed filters, members, scoped receipts, tampering and restart', t => {
  const a = device('a', 's1', 'a')
  const b = device('b', 's1', 'b')
  const settings = config(t, [a, b])
  let registry = createRegistry(settings)
  const first = list(registry, viewer, { limit: '1' })
  const cursor = first.nextCursor
  const expired = { status: 400, code: 'cursor-expired' }
  assert.throws(() => list(registry, admin, { limit: '1', cursor }), expired)
  assert.throws(() => list(registry, viewer, { limit: '1', cursor, q: 'Office' }), expired)
  assert.throws(() => list(registry, viewer, { limit: '2', cursor }), expired)
  const modified = (cursor[0] === 'A' ? 'B' : 'A') + cursor.slice(1)
  assert.throws(() => list(registry, viewer, { limit: '1', cursor: modified }), expired)
  registry.report(a.fingerprint, report(a))
  assert.throws(() => list(registry, viewer, { limit: '1', cursor }), expired)
  const afterReport = list(registry, viewer, { limit: '1' })
  registry.close()

  registry = createRegistry(settings)
  t.after(() => registry.close())
  assert.notEqual(registry.me(viewer).scopeRevision, afterReport.scopeRevision)
  assert.throws(() => list(registry, viewer, { limit: '1', cursor: afterReport.nextCursor }), expired)
})

test('unknown fields and invalid input cannot create a receipt', t => {
  const first = device('pc1', 's1', 'a')
  const registry = createRegistry(config(t, [first]))
  t.after(() => registry.close())
  const body = report(first)
  for (const invalid of [
    null, [], { ...body, site: 's2' }, { ...body, member: admin },
    { ...body, lastReportAt: new Date().toISOString() }, { ...body, os: 'unknown' },
    { ...body, os: 'freebsd' }, { ...body, sequence: 0 },
    { ...body, sequence: Number.MAX_SAFE_INTEGER + 1 }, { ...body, sequence: '1' },
    { ...body, version: '1.0.0-01' }, { ...body, version: '1.0.0\n' },
    { ...body, id: 'pc.1' }, { ...body, generation: 1.1 },
  ]) {
    assert.throws(() => registry.report(first.fingerprint, invalid), { status: 400 })
  }
  assert.equal(registry.detail(admin, first.id).device.lastReportAt, null)
  for (const query of ['limit=101', 'limit=0', 'limit=1e1', 'q=a&q=b', 'unexpected=1', 'sort=id', 'os=freebsd']) {
    assert.throws(() => registry.list(admin, new URLSearchParams(query)), { status: 400, code: 'invalid-query' })
  }
})
