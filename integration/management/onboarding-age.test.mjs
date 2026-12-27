import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const sites = [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }]
const now = Date.parse('2026-06-01T12:00:00.000Z')
const day = 86_400_000
const iso = time => new Date(time).toISOString()
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t, ids) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-onboarding-age-'))
  const db = join(directory, 'registry.sqlite')
  const devices = ids.map(id => ({
    id, name: id, site: id === 'moved' ? 's2' : 's1', generation: id === 'replaced' ? 2 : 1,
    fingerprint: Buffer.from(id).toString('hex').padEnd(64, '0'),
  }))
  const registry = createRegistry({
    db, devices, sites, members: [admin], organization: { id: 'org', label: 'Organization' },
    plannedAssets: [{ id: 'planned', name: 'Planned', site: 's1' }],
    collectionOutages: [{ site: 's2', lastConfirmedAt: null }],
  })
  t.after(() => registry.close())
  const database = new DatabaseSync(db)
  t.after(() => {
    database.close()
    rmSync(directory, { recursive: true, force: true })
  })
  database.exec('DELETE FROM enrollment_event')
  const insert = database.prepare(
    'INSERT INTO enrollment_event (id, kind, generation, site, recorded_at) VALUES (?, ?, ?, ?, ?)',
  )
  const clock = t.mock.method(Date, 'now', () => now)
  return {
    registry, clock, devices,
    event(id, { kind = 'registered', generation = 1, site = 's1', recordedAt = iso(now - day) } = {}) {
      insert.run(id, kind, generation, site, recordedAt)
      return { kind, recordedAt }
    },
    read(age, filters) {
      return registry.onboarding(admin, new URLSearchParams({
        stage: 'awaiting', collection: 'all', ...(age === undefined ? {} : { age }), ...filters,
      }))
    },
  }
}

test('age uses the latest current enrollment event and preserves outage and stage counts', t => {
  const known = ['moved', 'reactivated', 'registered', 'replaced', 'recent', 'present']
  const unknown = ['baseline', 'future', 'generation', 'invalid', 'missing', 'offset', 'retired', 'site']
  const { registry, devices, event, read } = fixture(t, [...known, ...unknown, 'suspended', 'reported'])
  const since = {
    moved: event('moved', { kind: 'moved', site: 's2' }),
    reactivated: event('reactivated', { kind: 'reactivated' }),
    registered: event('registered'),
    replaced: event('replaced', { kind: 'replaced', generation: 2 }),
    recent: event('recent', { recordedAt: iso(now - day + 1) }),
    present: event('present', { recordedAt: iso(now) }),
  }
  for (const [id, overrides] of [
    ['baseline', { kind: 'baseline' }],
    ['future', { recordedAt: iso(now + 1) }],
    ['generation', { generation: 2 }],
    ['invalid', { recordedAt: '2026-02-30T00:00:00.000Z' }],
    ['offset', { recordedAt: '2026-05-31T12:00:00.000+00:00' }],
    ['retired', { kind: 'retired' }],
    ['site', { site: 's2' }],
  ]) {
    // The newer sequence must win even when its timestamp sorts before the older row.
    event(id, { recordedAt: iso(now - 1) })
    event(id, overrides)
  }
  event('suspended')
  event('reported')
  registry.controlReport(admin, 'suspended', {
    action: 'suspend', revision: registry.detail(admin, 'suspended').device.reportControl.revision,
  })
  const reported = devices.find(device => device.id === 'reported')
  assert.deepEqual(registry.report(reported.fingerprint, {
    id: reported.id, generation: reported.generation, sequence: 1, os: 'linux', version: '1.0.0',
  }), { accepted: true })

  const counts = {
    planned: { outage: 0, unflagged: 1 },
    awaiting: { outage: 1, unflagged: known.length + unknown.length - 1 },
    suspended: { outage: 0, unflagged: 1 },
  }
  for (const [age, ids] of [
    ['all', [...known, ...unknown].sort()], ['day', known.slice(0, 4)], ['unknown', unknown],
  ]) {
    const page = read(age)
    assert.equal(page.asOf, iso(now))
    assert.equal(page.total, ids.length)
    assert.equal(page.nextCursor, null)
    assert.deepEqual(page.counts, counts)
    assert.deepEqual(page.items.map(row => [row.id, row.since, row.stage, row.collectionOutage]),
      ids.map(id => [id, since[id] ?? null, 'awaiting', id === 'moved']))
  }
  const outage = read('day', { collection: 'outage' })
  assert.deepEqual(outage.items.map(row => row.id), ['moved'])
  assert.deepEqual(outage.counts, counts)
  const scoped = read('day', { q: 'MOV', site: 's2', collection: 'unflagged' })
  assert.equal(scoped.total, 0)
  assert.deepEqual(scoped.counts, {
    planned: { outage: 0, unflagged: 0 },
    awaiting: { outage: 1, unflagged: 0 },
    suspended: { outage: 0, unflagged: 0 },
  })
  const { asOf, items, ...page } = read('all')
  assert.deepEqual(read(undefined), { ...page, items: items.map(({ since, ...item }) => item) })
})

test('age cursors bind all result evidence, recheck threshold crossings and keep first issue lifetime', t => {
  const ids = Array.from({ length: 42 }, (_, index) => `pc-${String(index).padStart(2, '0')}`)
  const { event, read, clock } = fixture(t, ids)
  for (const id of ids.slice(0, 21)) event(id)
  for (const id of ids.slice(21, -1)) event(id, { recordedAt: iso(now - day + 2) })
  event(ids.at(-1), { recordedAt: iso(now - day + 1) })

  const first = read('day')
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(row => row.id), ids.slice(0, 20))
  assert.ok(first.nextCursor)
  for (const age of [undefined, 'all', 'unknown']) {
    assert.throws(() => read(age, { cursor: first.nextCursor }), expired)
  }

  const dayNext = read('day', { cursor: first.nextCursor })
  assert.deepEqual(dayNext.items.map(row => row.id), ids.slice(20, 21))
  assert.equal(dayNext.nextCursor, null)

  const all = read('all')
  clock.mock.mockImplementation(() => now + 1)
  assert.throws(() => read('day', { cursor: first.nextCursor }), expired)
  assert.equal(read('day').total, 22)
  const allNext = read('all', { cursor: all.nextCursor })
  assert.equal(allNext.asOf, iso(now + 1))
  assert.deepEqual(allNext.items.map(row => row.id), ids.slice(20, 40))
  const changed = ids.at(-2)
  event(changed, { kind: 'reactivated', recordedAt: iso(now - day - 1) })
  assert.throws(() => read('all', { cursor: all.nextCursor }), expired)

  const refreshed = read('all')
  clock.mock.mockImplementation(() => now + 300_000)
  const second = read('all', { cursor: refreshed.nextCursor })
  assert.equal(second.asOf, iso(now + 300_000))
  assert.deepEqual(second.items.map(row => row.id), ids.slice(20, 40))
  const third = read('all', { cursor: second.nextCursor })
  assert.deepEqual(third.items.map(row => row.id), ids.slice(40))
  assert.equal(third.nextCursor, null)
  clock.mock.mockImplementation(() => now + 300_001)
  assert.throws(() => read('all', { cursor: second.nextCursor }), expired)
})
