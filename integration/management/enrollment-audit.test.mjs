import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const site = ' 서울 2 '
const admin = { id: 'system', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: ['s1'] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v' }
const invalidQuery = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const recordedAt = '2026-01-02T03:04:05.678Z'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-audit-'))
  const dbPath = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(dbPath)
  const plannedAssets = Array.from({ length: 11 }, (_, index) => ({
    id: `audit${index + 1}`, site: index % 2 === 0 ? 's1' : site, name: 'Private asset name',
  }))
  const enrollmentCandidates = plannedAssets.map(({ id }, index) => ({
    id, spkiSha256: (index + 1).toString(16).padStart(64, 'a'),
  }))
  const config = {
    db: dbPath, organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'First' }, { id: site, label: 'Second' }],
    members: [admin, other, viewer], devices: [], plannedAssets, enrollmentCandidates,
  }
  const registries = []
  t.after(() => {
    for (const registry of registries) registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const open = overrides => {
    const registry = createRegistry({ ...config, ...overrides })
    registries.push(registry)
    return registry
  }
  const registry = open()
  function change(id, action) {
    const { revision, spkiSha256 } = registry.enrollmentReview(admin, id)
    registry.enrollmentReview(admin, id, { action, revision, spkiSha256 })
  }
  for (let index = 0; index < plannedAssets.length; index++) {
    change(plannedAssets[index].id, 'approve')
    if (index < 10) change(plannedAssets[index].id, 'revoke')
  }
  db.prepare('UPDATE enrollment_review_audit SET recorded_at = ?').run(recordedAt)
  const access = () => db.prepare('SELECT * FROM enrollment_audit_access ORDER BY rowid').all().map(row => ({ ...row }))
  return { db, registry, open, change, access, plannedAssets, enrollmentCandidates }
}

function list(registry, query, member = admin) {
  return registry.enrollmentAudit(member, new URLSearchParams(query))
}

test('scoped enrollment audit projects exact fields and pages tied timestamps by ordinal', t => {
  const { registry, enrollmentCandidates } = fixture(t)
  const session = registry.me(admin)
  assert.equal(session.enrollmentAuditSupported, true)
  assert.equal(registry.me(viewer).enrollmentAuditSupported, undefined)
  const first = list(registry)
  assert.deepEqual(Object.keys(first).sort(), ['items', 'nextCursor', 'scopeRevision', 'total'])
  assert.equal(first.scopeRevision, session.scopeRevision)
  assert.equal(first.total, 21)
  assert.equal(first.items.length, 20)
  assert.ok(first.nextCursor.length <= 512)
  assert.deepEqual(first.items[0], {
    eventId: first.items[0].eventId, id: 'audit11', siteId: 's1', action: 'approve', actor: 'system',
    recordedAt, fingerprintSuffix: enrollmentCandidates[10].spkiSha256.slice(-12),
  })
  const last = list(registry, { cursor: first.nextCursor })
  assert.equal(last.total, 21)
  assert.equal(last.nextCursor, null)
  assert.equal(last.items.length, 1)
  const items = [...first.items, ...last.items]
  assert.deepEqual(items.map(({ id, action }) => [id, action]), [
    ['audit11', 'approve'],
    ...Array.from({ length: 10 }, (_, index) => 10 - index)
      .flatMap(index => [[`audit${index}`, 'revoke'], [`audit${index}`, 'approve']]),
  ])
  assert.equal(new Set(items.map(({ eventId }) => eventId)).size, 21)
  for (const item of items) {
    assert.match(item.eventId, /^[a-f0-9]{64}$/)
    assert.match(item.fingerprintSuffix, /^[a-f0-9]{12}$/)
    assert.equal(item.recordedAt, recordedAt)
  }
  assert.deepEqual(list(registry).items, first.items)
  assert.deepEqual(list(registry, { device: 'audit2', site, action: 'revoke' }).items,
    items.filter(item => item.id === 'audit2' && item.action === 'revoke'))
  assert.equal(list(registry, { device: 'audit' }).total, 0)
  assert.equal(list(registry, { site: site.trim() }).total, 0)
})

test('candidate removal preserves history while deleted sites hide their historical events', t => {
  const { registry, open, plannedAssets } = fixture(t)
  const first = list(registry)
  const moved = open({
    plannedAssets: plannedAssets.map(asset => ({ ...asset, site: 's1' })), enrollmentCandidates: [],
  })
  assert.equal(moved.me(admin).enrollmentAuditSupported, true)
  assert.equal(moved.me(admin).enrollmentReviewSupported, undefined)
  assert.throws(() => list(moved, { cursor: first.nextCursor }), expired)
  assert.equal(list(moved, { site }).total, 10)
  const [invalidated] = list(moved, { action: 'invalidate' }).items
  assert.equal(invalidated.id, 'audit11')
  assert.equal(invalidated.actor, null)
  assert.equal(new Date(invalidated.recordedAt).toISOString(), invalidated.recordedAt)
  const restricted = open({
    sites: [{ id: 's1', label: 'First' }],
    plannedAssets: plannedAssets.map(asset => ({ ...asset, site: 's1' })), enrollmentCandidates: [],
  })
  assert.equal(list(restricted).total, 12)
  assert.equal(list(restricted, { site }).total, 0)
  assert.equal(list(restricted, { device: 'audit2' }).total, 0)
  assert.equal(list(restricted, { device: 'audit11', action: 'approve' }).items[0].eventId,
    first.items[0].eventId)
})

test('commits errors with redacted filters and invalidates stale or altered cursors', t => {
  const { registry, access, change } = fixture(t)
  assert.throws(() => list(registry, 'unknown=private', viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => list(registry, undefined, null), { status: 401, code: 'unauthenticated' })
  assert.equal(access().length, 0)
  const { nextCursor } = list(registry)
  const clock = t.mock.method(Date, 'now', () => new Date(recordedAt).getTime())
  const liveCursor = list(registry).nextCursor
  clock.mock.mockImplementation(() => new Date(recordedAt).getTime() + 5 * 60_000)
  assert.throws(() => list(registry, { cursor: liveCursor }), expired)
  clock.mock.restore()
  assert.throws(() => list(registry, { cursor: nextCursor }, other), expired)
  assert.throws(() => list(registry, { cursor: nextCursor, action: 'approve' }), expired)
  assert.throws(() => list(registry, { cursor: `A${nextCursor}` }), expired)
  assert.throws(() => list(registry, { cursor: 'A'.repeat(513) }), expired)
  change('audit11', 'revoke')
  assert.throws(() => list(registry, { cursor: nextCursor }), expired)
  for (const query of ['device=', 'device=a&device=b', 'device=a%0A', 'site=+', 'action=private',
    'unknown=private', 'cursor=']) {
    assert.throws(() => list(registry, query), invalidQuery)
  }
  assert.equal(list(registry, { device: 'missing', site: 'private', action: 'approve' }).total, 0)
  assert.equal(list(registry, { device: 'audit2', site, action: 'invalidate' }).total, 0)
  const rows = access()
  assert.deepEqual(rows.map(row => row.result), [
    'ok', 'ok', ...Array(6).fill('cursor-expired'), ...Array(7).fill('invalid-query'), 'ok', 'ok',
  ])
  assert.deepEqual(rows[0], {
    actor_hash: actorHash(admin), organization_id: 'org', scope_revision: registry.me(admin).scopeRevision,
    device: null, site_id: null, action: null, recorded_at: rows[0].recorded_at, result: 'ok', returned_count: 20,
  })
  assert.equal(new Date(rows[0].recorded_at).toISOString(), rows[0].recorded_at)
  assert.equal(rows[3].actor_hash, actorHash(other))
  for (const row of rows.filter(row => row.result !== 'ok')) {
    assert.equal(row.returned_count, 0)
    assert.equal(row.device, null)
    assert.equal(row.site_id, null)
  }
  assert.equal(rows.at(-2).device, null)
  assert.equal(rows.at(-2).site_id, null)
  assert.equal(rows.at(-1).device, 'audit2')
  assert.equal(rows.at(-1).site_id, site)
  assert.equal(rows.at(-1).action, 'invalidate')
})

test('access insertion failure blocks responses and rolls back trigger side effects', t => {
  const { db, registry, access } = fixture(t)
  db.exec(`
    CREATE TABLE audit_probe (value INTEGER);
    CREATE TRIGGER block_access BEFORE INSERT ON enrollment_audit_access BEGIN
      INSERT INTO audit_probe VALUES (1);
      SELECT RAISE(IGNORE);
    END;
  `)
  for (const query of [undefined, { unknown: 'private' }, { cursor: 'malformed' }]) {
    assert.throws(() => list(registry, query), /enrollment audit access insertion failed/)
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM audit_probe').get().count, 0)
  assert.equal(access().length, 0)
  db.exec('DROP TRIGGER block_access')
  assert.equal(list(registry).total, 21)
  assert.equal(access().length, 1)
})
