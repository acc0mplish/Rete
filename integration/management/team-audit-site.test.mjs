import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const west = 'west'
const east = '  서울 + R&D  '
const sites = [west, east]
const start = Date.parse('2026-01-01T00:00:00.000Z')
const admin = { id: 'manager', role: 'admin', label: 'Manager', issuer: 'fixture', subject: 'manager', sites: [] }
const viewer = { ...admin, id: 'reader', subject: 'reader', role: 'viewer', sites: [west] }
const device = { id: 'pc1', name: 'Synthetic device', generation: 1, fingerprint: 'a'.repeat(64), site: west }
const other = { ...device, id: 'pc2', fingerprint: 'b'.repeat(64) }
const invalid = { status: 400, code: 'invalid-query' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-team-audit-site-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function open(current = device, allowed = sites) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db,
      organization: { id: 'org', label: 'Synthetic organization' },
      sites: allowed.map(id => ({ id, label: id })),
      devices: [current, other].filter(asset => allowed.includes(asset.site)),
      members: [admin, ...(allowed.includes(west) ? [viewer] : [])],
      memberTeams: ['Alpha', 'Beta'].map(id => ({
        id, label: id, memberIds: allowed.includes(west) ? [viewer.id] : [],
      })),
    })
  }

  open()
  return {
    open, inspect,
    query: (params = {}, actor = admin) => registry.teamBookAudit(actor, new URLSearchParams(params)),
    counts: () => inspect.prepare('SELECT returned_count FROM team_book_audit_access ORDER BY rowid')
      .all().map(row => row.returned_count),
    shareAndRevoke(id = device.id, teamId = 'Alpha') {
      const { revision } = registry.teamBook(admin)
      const { editVersion } = registry.detail(admin, id).device
      const page = registry.teamBook(admin, { action: 'share', revision, id, teamId, editVersion })
      const { grantId } = page.items.find(row => row.id === id && row.teamId === teamId)
      registry.teamBook(admin, { action: 'revoke', revision: page.revision, grantId })
      return grantId
    },
  }
}

const identity = page => page.items.map(({ grantId, action, siteId, generation }) =>
  [grantId, action, siteId, generation])

test('filters the same installation by recorded site before and after a move and re-registration', t => {
  const f = fixture(t)
  const original = f.shareAndRevoke()
  const movedDevice = { ...device, site: east }
  f.open(movedDevice)
  const moved = f.shareAndRevoke()
  const replacement = { ...movedDevice, generation: 2, fingerprint: 'c'.repeat(64) }
  f.open(replacement)
  const replacementGrant = f.shareAndRevoke()
  f.shareAndRevoke(device.id, 'Beta')
  f.shareAndRevoke(other.id)

  const filters = { device: device.id, team: 'Alpha' }
  const oldSite = f.query({ ...filters, site: west })
  assert.equal(oldSite.site, west)
  assert.equal(oldSite.total, 2)
  assert.equal(oldSite.nextCursor, null)
  assert.deepEqual(identity(oldSite), [
    [original, 'revoke', west, 1], [original, 'share', west, 1],
  ])

  const currentSite = f.query({ ...filters, site: east })
  assert.equal(currentSite.site, east)
  assert.equal(currentSite.total, 4)
  assert.deepEqual(identity(currentSite), [
    [replacementGrant, 'revoke', east, 2], [replacementGrant, 'share', east, 2],
    [moved, 'revoke', east, 1], [moved, 'share', east, 1],
  ])

  const selected = f.query({ ...filters, site: east, action: 'share', generation: '1' })
  assert.equal(selected.generation, 1)
  assert.equal(selected.total, 1)
  assert.deepEqual(identity(selected), [[moved, 'share', east, 1]])
  const unfilteredSite = f.query(filters)
  assert.equal(Object.hasOwn(unfilteredSite, 'site'), false)
  assert.deepEqual(identity(unfilteredSite), [...identity(currentSite), ...identity(oldSite)])

  f.open(replacement, [east])
  assert.throws(() => f.query({ site: west }), invalid)
  assert.deepEqual(identity(f.query(filters)), identity(currentSite))
})

test('paginates matching site rows and binds the cursor even when omitting site selects identical rows', t => {
  const f = fixture(t)
  f.open({ ...device, site: east })
  const expected = Array.from({ length: 21 }, () => f.shareAndRevoke()).reverse()
  f.shareAndRevoke(device.id, 'Beta')
  f.shareAndRevoke(other.id)
  const filters = { device: device.id, team: 'Alpha', action: 'share' }
  const first = f.query({ ...filters, site: east })
  assert.equal(first.site, east)
  assert.equal(first.total, 21)
  assert.deepEqual(identity(first), expected.slice(0, 20).map(id => [id, 'share', east, 1]))
  assert.equal(typeof first.nextCursor, 'string')
  assert.ok(first.nextCursor.length > 0)

  const legacy = f.query(filters)
  assert.equal(legacy.total, first.total)
  assert.deepEqual(legacy.items, first.items)
  const expired = { status: 400, code: 'cursor-expired' }
  assert.throws(() => f.query({ ...filters, cursor: first.nextCursor }), expired)
  assert.throws(() => f.query({ ...filters, site: west, cursor: first.nextCursor }), expired)
  assert.throws(() => f.query({ ...filters, site: east, cursor: legacy.nextCursor }), expired)

  const second = f.query({ ...filters, site: east, cursor: first.nextCursor })
  assert.equal(second.site, east)
  assert.equal(second.total, 21)
  assert.equal(second.nextCursor, null)
  assert.deepEqual(identity(second), [[expected[20], 'share', east, 1]])
  assert.deepEqual(f.counts(), [20, 20, 1])
})

test('requires administrator access before validating an exact allowed site', t => {
  const f = fixture(t)
  const duplicate = [['site', west], ['site', west]]
  assert.throws(() => f.query(duplicate, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => f.query({ site: '' }, null), { status: 401, code: 'unauthenticated' })
  for (const site of ['', ' \t\n', 'unknown', east.trim()]) {
    assert.throws(() => f.query({ site }), invalid, JSON.stringify(site))
  }
  assert.throws(() => f.query(duplicate), invalid)
  assert.deepEqual(f.counts(), [])
  const empty = f.query({ site: east })
  assert.equal(empty.site, east)
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.items, [])
  assert.deepEqual(f.counts(), [0])
})

test('site-filtered reads roll back when the access audit cannot be written', t => {
  const f = fixture(t)
  const grantId = f.shareAndRevoke()
  const filters = { site: west, action: 'share' }
  f.inspect.exec(`
    CREATE TABLE fixture_probe (attempt INTEGER NOT NULL);
    CREATE TRIGGER fixture_access_failure BEFORE INSERT ON team_book_audit_access
    BEGIN INSERT INTO fixture_probe VALUES (1); SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => f.query(filters), { status: 503, code: 'unavailable' })
  assert.deepEqual(f.counts(), [])
  assert.deepEqual(f.inspect.prepare('SELECT attempt FROM fixture_probe').all(), [])
  f.inspect.exec('DROP TRIGGER fixture_access_failure')
  assert.deepEqual(identity(f.query(filters)), [[grantId, 'share', west, 1]])
  assert.deepEqual(f.counts(), [1])
})
