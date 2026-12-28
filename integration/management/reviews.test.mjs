import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const other = { ...admin, id: 'other', subject: 'other' }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const devices = ['1', '2'].map(id => (
  { id: `pc${id}`, name: `PC ${id}`, site: 'a', generation: 1, fingerprint: id.repeat(64) }
))
const sites = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
const outage = [{ site: 'a', lastConfirmedAt: null }]
const stale = { status: 409, code: 'stale-review' }
const missing = { status: 404, code: 'not-found' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-reviews-'))
  const db = join(directory, 'fleet.sqlite')
  const openRegistries = []
  t.after(() => {
    for (const registry of openRegistries) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    open(overrides) {
      const registry = createRegistry({
        db, organization: { id: 'org', label: 'Org' },
        members: [admin, other, viewer], devices, sites, ...overrides,
      })
      openRegistries.push(registry)
      return registry
    },
    inspect(operation) {
      const connection = new DatabaseSync(db)
      try {
        return operation(connection)
      } finally {
        connection.close()
      }
    },
  }
}

const read = registry => registry.siteReview(admin, 'a')
const write = (registry, member, action, { revision }) =>
  registry.reviewSite(member, 'a', { action, revision })

function report(registry, { id, generation, fingerprint }, sequence) {
  registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0' })
}

test('admin reviews the full current diagnosis with raw DTOs and strict write validation', t => {
  const registry = fixture(t).open()
  const initial = read(registry)
  assert.match(initial.revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(initial, {
    siteId: 'a', cause: 'report-delay', affected: 2, revision: initial.revision,
    acknowledgedBy: null, acknowledgedAt: null, owner: null, claimedAt: null,
  })
  assert.throws(() => registry.siteReview(null, 'a'), { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry.siteReview({ ...admin, subject: viewer.subject }, 'a'),
    { status: 403, code: 'no-membership' })
  for (const site of ['a', 'absent']) {
    assert.throws(() => registry.siteReview({ ...viewer, role: 'admin' }, site),
      { status: 403, code: 'forbidden' })
    assert.throws(() => registry.reviewSite(viewer, site, {}), { status: 403, code: 'forbidden' })
  }
  assert.throws(() => registry.siteReview(admin, 'absent'), missing)
  assert.throws(() => registry.siteReview(admin, 'b'), missing)
  assert.throws(() => registry.reviewSite(admin, 'a',
    { action: 'claim', revision: initial.revision, owner: other.id }), { status: 400, code: 'invalid-review' })
  assert.throws(() => write(registry, admin, 'claim', initial), stale)
  report(registry, devices[0], 1)
  const one = read(registry)
  assert.equal(one.affected, 1)
  assert.throws(() => write(registry, admin, 'acknowledge', initial), stale)
  report(registry, devices[0], 2)
  const { id, editVersion } = registry.detail(admin, devices[1].id).device
  registry.assign(admin, { targets: [{ id, editVersion }], changes: { group: 'Support' } })
  assert.deepEqual(read(registry), one)
  report(registry, devices[1], 1)
  assert.throws(() => write(registry, admin, 'acknowledge', one), missing)
  assert.throws(() => read(registry), missing)
})

test('same revision allows one claimant across connections and current retries are idempotent', async t => {
  const fleet = fixture(t)
  const first = fleet.open()
  const second = fleet.open()
  const initial = read(first)
  const checked = write(first, admin, 'acknowledge', initial)
  assert.notEqual(checked.revision, initial.revision)
  assert.equal(checked.acknowledgedBy, admin.id)
  assert.equal(new Date(checked.acknowledgedAt).toISOString(), checked.acknowledgedAt)
  assert.throws(() => write(second, other, 'acknowledge', checked), stale)
  assert.deepEqual(write(second, admin, 'acknowledge', checked), checked)
  const results = await Promise.allSettled([
    Promise.resolve().then(() => write(first, other, 'claim', checked)),
    Promise.resolve().then(() => write(second, admin, 'claim', checked)),
  ])
  const [winner, loser] = results
  assert.equal(winner.status, 'fulfilled')
  assert.equal(loser.status, 'rejected')
  assert.equal(loser.reason.code, stale.code)
  const claimed = winner.value
  assert.equal(claimed.owner, other.id)
  assert.equal(new Date(claimed.claimedAt).toISOString(), claimed.claimedAt)
  assert.equal(claimed.acknowledgedAt, checked.acknowledgedAt)
  assert.notEqual(claimed.revision, checked.revision)
  const restarted = fleet.open()
  assert.deepEqual(read(restarted), claimed)
  assert.deepEqual(write(restarted, other, 'claim', claimed), claimed)
  assert.deepEqual(write(restarted, admin, 'acknowledge', claimed), claimed)
  assert.throws(() => write(restarted, admin, 'claim', claimed), stale)
  assert.equal(fleet.inspect(db => db.prepare('SELECT count(*) AS n FROM site_review_audit').get().n), 2)

  const replacement = { ...admin, issuer: 'new-issuer' }
  const ownerReplacement = { ...other, subject: 'new-subject' }
  const changed = fleet.open({ members: [replacement, ownerReplacement] })
  assert.throws(() => write(changed, replacement, 'acknowledge', claimed), stale)
  assert.throws(() => write(changed, ownerReplacement, 'claim', claimed), stale)
})

test('outage transitions and rebinding prevent old acknowledgements from returning', t => {
  const fleet = fixture(t)
  const open = overrides => fleet.open({ collectionOutages: outage, ...overrides })
  const first = open()
  const checked = write(first, admin, 'acknowledge', read(first))
  assert.equal(checked.cause, 'collection-outage')
  assert.equal(checked.affected, 2)
  assert.deepEqual(read(open()), checked)
  fleet.open()
  const redeclared = open()
  assert.equal(read(redeclared).acknowledgedBy, null)
  assert.throws(() => write(redeclared, admin, 'claim', checked), stale)

  const confirmed = open({ collectionOutages: [{ site: 'a', lastConfirmedAt: '2020-01-01T00:00:00.000Z' }] })
  const confirmedCheck = write(confirmed, admin, 'acknowledge', read(confirmed))
  const beforeMove = open()
  assert.equal(read(beforeMove).acknowledgedBy, null)
  assert.notEqual(read(beforeMove).revision, confirmedCheck.revision)
  const moved = [{ ...devices[0], site: 'b' }, devices[1]]
  const before = write(beforeMove, admin, 'acknowledge', read(beforeMove))
  open({ devices: moved })
  const returned = open()
  assert.equal(read(returned).acknowledgedBy, null)
  assert.throws(() => write(returned, admin, 'claim', before), stale)
  const beforeRegistration = write(returned, admin, 'acknowledge', read(returned))
  const registered = [{ ...devices[0], generation: 2, fingerprint: '3'.repeat(64) }, devices[1]]
  const rebound = open({ devices: registered })
  assert.equal(read(rebound).acknowledgedBy, null)
  assert.throws(() => write(rebound, admin, 'claim', beforeRegistration), stale)
})

test('audit failure rolls back the acknowledgement and claim', t => {
  const fleet = fixture(t)
  const registry = fleet.open()
  let current = read(registry)
  for (const action of ['acknowledge', 'claim']) {
    fleet.inspect(db => db.exec(`
      CREATE TRIGGER fail_audit BEFORE INSERT ON site_review_audit
      BEGIN SELECT RAISE(ABORT, 'test audit failure'); END;
    `))
    assert.throws(() => write(registry, admin, action, current), /test audit failure/)
    assert.deepEqual(read(registry), current)
    fleet.inspect(db => db.exec('DROP TRIGGER fail_audit'))
    current = write(registry, admin, action, current)
  }
  assert.equal(current.owner, admin.id)
})

for (const action of ['acknowledge', 'claim']) {
  const stateEvent = action === 'acknowledge' ? 'INSERT' : 'UPDATE'
  const faults = {
    'ignored state write': `BEFORE ${stateEvent} ON site_review
      BEGIN SELECT RAISE(IGNORE); END`,
    'ignored audit insert': `BEFORE INSERT ON site_review_audit
      BEGIN SELECT RAISE(IGNORE); END`,
    'deleted audit row': `AFTER INSERT ON site_review_audit
      BEGIN DELETE FROM site_review_audit
        WHERE site = NEW.site AND basis = NEW.basis AND action = NEW.action; END`,
    'modified audit row': `AFTER INSERT ON site_review_audit
      BEGIN UPDATE site_review_audit SET actor_hash = 'modified'
        WHERE site = NEW.site AND basis = NEW.basis AND action = NEW.action; END`,
    'modified state row': `AFTER ${stateEvent} ON site_review
      BEGIN UPDATE site_review SET acknowledged_actor = 'modified'
        WHERE site = NEW.site AND basis = NEW.basis; END`,
    'extra state write at another site': `AFTER INSERT ON site_review_audit
      BEGIN UPDATE site_review SET acknowledged_actor = 'modified' WHERE site = 'b'; END`,
  }
  for (const [fault, trigger] of Object.entries(faults)) {
    test(`${action} rolls back on ${fault} and can be retried once`, t => {
      const fleet = fixture(t)
      const registry = fleet.open({ devices: [...devices, {
        ...devices[0], id: 'pc3', site: 'b', fingerprint: '3'.repeat(64),
      }] })
      registry.reviewSite(admin, 'b', { action: 'acknowledge', revision: registry.siteReview(admin, 'b').revision })
      const initial = read(registry)
      const current = action === 'claim' ? write(registry, admin, 'acknowledge', initial) : initial
      const member = action === 'claim' ? other : admin
      const snapshot = () => fleet.inspect(db => ({
        reviews: db.prepare('SELECT * FROM site_review ORDER BY site, basis').all(),
        audits: db.prepare('SELECT * FROM site_review_audit ORDER BY site, basis, action').all(),
      }))
      const before = snapshot()

      fleet.inspect(db => db.exec(`CREATE TRIGGER review_fault ${trigger};`))
      assert.throws(() => write(registry, member, action, current), { status: 503, code: 'unavailable' })
      assert.deepEqual(read(registry), current)
      assert.deepEqual(snapshot(), before)
      fleet.inspect(db => db.exec('DROP TRIGGER review_fault'))

      const updated = write(registry, member, action, current)
      assert.notEqual(updated.revision, current.revision)
      assert.deepEqual(read(registry), updated)
      assert.equal(updated.acknowledgedBy, admin.id)
      if (action === 'claim') {
        assert.equal(updated.acknowledgedAt, current.acknowledgedAt)
        assert.equal(updated.owner, other.id)
      }
      const after = snapshot()
      assert.equal(after.audits.length, before.audits.length + 1)
      const review = after.reviews.find(row => row.site === 'a')
      const audit = after.audits.find(row => row.site === 'a' && row.action === action)
      const receivedAt = action === 'claim' ? updated.claimedAt : updated.acknowledgedAt
      assert.equal(new Date(receivedAt).toISOString(), receivedAt)
      assert.deepEqual({ ...audit }, {
        site: 'a', basis: review.basis, action, actor: member.id, received_at: receivedAt,
        actor_hash: createHash('sha256').update(JSON.stringify([member.issuer, member.subject, member.id])).digest('hex'),
      })
      assert.deepEqual(write(registry, member, action, updated), updated)
      assert.deepEqual(snapshot(), after)
    })
  }
}

for (const collectionOutages of [[], outage]) {
  const cause = collectionOutages.length ? 'collection-outage' : 'report-delay'
  test(`report control invalidates ${cause} reviews across restart and resume`, t => {
    const fleet = fixture(t)
    const open = () => fleet.open({ collectionOutages })
    const change = (registry, { id }, action) => {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action, revision })
    }
    const claim = registry => write(registry, other, 'claim', write(registry, admin, 'acknowledge', read(registry)))
    const first = open()
    const original = claim(first)
    assert.deepEqual(read(open()), original)
    assert.equal(original.affected, 2)
    assert.equal(original.cause, cause)

    change(first, devices[0], 'suspend')
    const suspended = read(first)
    assert.equal(suspended.affected, 1)
    assert.equal(suspended.acknowledgedBy, null)
    assert.equal(suspended.owner, null)
    assert.throws(() => write(first, other, 'claim', original), stale)
    const reduced = claim(first)

    const restarted = open()
    assert.deepEqual(read(restarted), reduced)
    change(restarted, devices[1], 'suspend')
    assert.throws(() => read(restarted), missing)
    assert.throws(() => write(restarted, admin, 'acknowledge', reduced), missing)
    change(restarted, devices[1], 'resume')
    const sameReducedSet = read(restarted)
    assert.equal(sameReducedSet.affected, 1)
    assert.equal(sameReducedSet.acknowledgedBy, null)
    assert.equal(sameReducedSet.owner, null)
    assert.throws(() => write(restarted, other, 'claim', reduced), stale)

    change(restarted, devices[0], 'resume')
    const restored = read(open())
    assert.equal(restored.affected, 2)
    assert.equal(restored.acknowledgedBy, null)
    assert.equal(restored.owner, null)
    assert.throws(() => write(restarted, admin, 'acknowledge', original), stale)
  })
}

const queue = (registry, member = admin) => registry.siteReviewQueue(member, new URLSearchParams())
const queueWithChanges = (registry, member = admin) =>
  registry.siteReviewQueue(member, new URLSearchParams(), true)
const queueRow = (siteId, status, cause = 'report-delay', affected = 1) =>
  ({ siteId, cause, affected, status })

test('review queue exposes only current diagnostics in status, cause, count and JS ID order', t => {
  const siteIds = ['a', 'b', 'c', 'd', 'empty', '\uE000', '𐀀', ' 현장 ']
  const fleet = fixture(t)
  const registry = fleet.open({
    sites: siteIds.map(id => ({ id, label: 'Same label' })),
    devices: ['a', 'b', 'b', 'c', 'c', 'd', '\uE000', '𐀀', ' 현장 '].map((site, index) => ({
      id: `pc${index}`, site, name: 'Private device name', generation: 1,
      fingerprint: String(index + 1).repeat(64),
    })),
    collectionOutages: [{ site: 'd', lastConfirmedAt: null }],
  })
  const review = (site, member, action) => registry.reviewSite(member, site, {
    action, revision: registry.siteReview(member, site).revision,
  })
  for (const site of ['a', 'c', 'd']) review(site, admin, 'acknowledge')
  review('c', admin, 'claim')
  review('d', other, 'claim')

  const snapshot = () => fleet.inspect(db => ['site_review', 'site_review_audit'].map(table =>
    db.prepare(`SELECT * FROM ${table} ORDER BY site, basis`).all()))
  const before = snapshot()
  const session = registry.me(admin)
  const start = Date.now()
  const result = queue(registry)
  const end = Date.now()
  assert.equal(new Date(result.asOf).toISOString(), result.asOf)
  assert.ok(Date.parse(result.asOf) >= start && Date.parse(result.asOf) <= end)
  const common = [
    queueRow('b', 'new', 'report-delay', 2),
    queueRow(' 현장 ', 'new'), queueRow('𐀀', 'new'), queueRow('\uE000', 'new'),
    queueRow('a', 'unclaimed'),
  ]
  assert.deepEqual(result, {
    scopeRevision: session.scopeRevision, asOf: result.asOf,
    items: [...common, queueRow('c', 'mine', 'report-delay', 2), queueRow('d', 'other', 'collection-outage')],
  })
  assert.deepEqual(queue(registry, other).items, [
    ...common, queueRow('d', 'mine', 'collection-outage'), queueRow('c', 'other', 'report-delay', 2),
  ])
  const watched = queueWithChanges(registry)
  assert.equal(watched.scopeRevision, result.scopeRevision)
  assert.deepEqual(watched.items.map(({ changeRevision, ...row }) => {
    assert.match(changeRevision, /^[0-9a-f]{64}$/)
    return row
  }), result.items)
  assert.ok(result.items.length <= session.scope.sites.length)
  const allowed = new Set(session.scope.sites.map(({ id }) => id))
  assert.ok(result.items.every(({ siteId }) => allowed.has(siteId)))
  for (const row of result.items) {
    const { cause, affected } = registry.siteReview(admin, row.siteId)
    assert.deepEqual({ cause: row.cause, affected: row.affected }, { cause, affected })
  }

  assert.throws(() => queue(registry, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => queue(registry, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => queue(registry, { ...other, subject: 'imposter' }), { status: 403, code: 'no-membership' })
  assert.deepEqual(snapshot(), before)
})

test('queue change revision tracks same-count evidence changes independently of review actions', t => {
  const fleet = fixture(t)
  const registry = fleet.open()
  const ageReport = device => fleet.inspect(db => db.prepare(
    'UPDATE installation SET received_at = ? WHERE id = ?',
  ).run('2020-01-01T00:00:00.000Z', device.id))
  report(registry, devices[0], 1)
  const initial = queueWithChanges(registry)
  const [row] = initial.items
  const detail = read(registry)
  const acknowledged = write(registry, admin, 'acknowledge', detail)
  const basis = fleet.inspect(db => db.prepare('SELECT basis FROM site_review').get().basis)
  const expected = createHash('sha256').update(JSON.stringify([initial.scopeRevision, basis])).digest('hex')
  assert.deepEqual(row, { ...queueRow('a', 'new'), changeRevision: expected })
  assert.notEqual(row.changeRevision, detail.revision)
  assert.deepEqual(queueWithChanges(registry).items, [{ ...row, status: 'unclaimed' }])
  write(registry, admin, 'claim', acknowledged)
  assert.deepEqual(queueWithChanges(registry).items, [{ ...row, status: 'mine' }])
  assert.notEqual(queueWithChanges(registry, other).items[0].changeRevision, expected)
  assert.throws(() => queueWithChanges(registry, viewer), { status: 403, code: 'forbidden' })

  ageReport(devices[0])
  report(registry, devices[1], 1)
  const { items: [replacement], scopeRevision } = queueWithChanges(registry)
  assert.equal(scopeRevision, initial.scopeRevision)
  const { changeRevision, ...rest } = replacement
  assert.deepEqual(rest, queueRow('a', 'new'))
  assert.notEqual(changeRevision, expected)

  report(registry, devices[0], 2)
  ageReport(devices[0])
  const { changeRevision: updated, ...sameRow } = queueWithChanges(registry).items[0]
  assert.deepEqual(sameRow, rest)
  assert.notEqual(updated, changeRevision)
})

test('queue orders new collection outages before larger report delays and tracks outage generation', t => {
  const fleet = fixture(t)
  const configured = [{ ...devices[0], site: 'b' }, devices[1], {
    ...devices[1], id: 'pc3', fingerprint: '3'.repeat(64),
  }]
  const open = collectionOutages => fleet.open({ devices: configured, collectionOutages })
  const declaration = [{ site: 'b', lastConfirmedAt: null }]
  const registry = open(declaration)
  const expected = [queueRow('b', 'new', 'collection-outage'), queueRow('a', 'new', 'report-delay', 2)]
  assert.deepEqual(queue(registry).items, expected)
  const checked = registry.reviewSite(admin, 'b', {
    action: 'acknowledge', revision: registry.siteReview(admin, 'b').revision,
  })
  registry.reviewSite(other, 'b', { action: 'claim', revision: checked.revision })
  assert.deepEqual(queue(open(declaration), other).items, [
    queueRow('a', 'new', 'report-delay', 2), queueRow('b', 'mine', 'collection-outage'),
  ])
  assert.deepEqual(queue(open([])).items, [queueRow('a', 'new', 'report-delay', 2), queueRow('b', 'new')])
  assert.deepEqual(queue(open(declaration)).items, expected)
})

test('queue identifies current owner by issuer, subject and ID across registry reopen', t => {
  const fleet = fixture(t)
  const first = fleet.open()
  write(first, other, 'claim', write(first, admin, 'acknowledge', read(first)))
  assert.deepEqual(queue(fleet.open(), other).items, [queueRow('a', 'mine', 'report-delay', 2)])
  for (const replacement of [{ ...other, subject: 'replacement' }, { ...other, issuer: 'other-issuer' },
    { ...other, id: 'replacement' }]) {
    const reopened = fleet.open({ members: [admin, replacement] })
    assert.deepEqual(queue(reopened, replacement).items, [queueRow('a', 'other', 'report-delay', 2)])
  }
})

for (const collectionOutages of [[], outage]) {
  const cause = collectionOutages.length ? 'collection-outage' : 'report-delay'
  test(`review queue recalculates ${cause} against report sequence and control history`, t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const fleet = fixture(t)
    const registry = fleet.open({ collectionOutages })
    const ageReport = () => t.mock.timers.tick(901_000)
    report(registry, devices[0], 1)
    ageReport()
    const claimed = write(registry, other, 'claim', write(registry, admin, 'acknowledge', read(registry)))
    assert.deepEqual(queue(registry, other).items, [queueRow('a', 'mine', cause, 2)])
    report(registry, devices[0], 2)
    ageReport()
    assert.deepEqual(queue(registry, other).items, [
      queueRow('a', collectionOutages.length ? 'mine' : 'new', cause, 2),
    ])
    if (collectionOutages.length) assert.deepEqual(read(registry), claimed)
    else assert.notEqual(read(registry).revision, claimed.revision)

    const control = action => {
      const { revision } = registry.detail(admin, devices[0].id).device.reportControl
      registry.controlReport(admin, devices[0].id, { action, revision })
    }
    control('suspend')
    assert.deepEqual(queue(registry).items, [queueRow('a', 'new', cause, 1)])
    const reduced = write(registry, other, 'claim', write(registry, admin, 'acknowledge', read(registry)))
    control('resume')
    const restored = queue(registry, other).items
    assert.deepEqual(restored, [queueRow('a', 'new', cause, 2)])
    control('suspend')
    assert.deepEqual(queue(registry, other).items, [queueRow('a', 'new', cause, 1)])
    assert.notEqual(read(registry).revision, reduced.revision)
  })
}

test('queue drops resolved diagnostics and invalidates a prior review after rebinding', t => {
  const fleet = fixture(t)
  const first = fleet.open()
  write(first, admin, 'claim', write(first, admin, 'acknowledge', read(first)))
  const replaced = { ...devices[0], generation: 2, fingerprint: '3'.repeat(64) }
  const rebound = fleet.open({ devices: [replaced, devices[1]] })
  assert.deepEqual(queue(rebound).items, [queueRow('a', 'new', 'report-delay', 2)])
  report(rebound, replaced, 1)
  assert.deepEqual(queue(rebound).items, [queueRow('a', 'new')])
  report(rebound, devices[1], 1)
  assert.deepEqual(queue(rebound).items, [])
})

test('review queue SQLite plan searches assignment by site and looks up installation by key', t => {
  const prepare = DatabaseSync.prototype.prepare
  const lookups = []
  const fullReads = []
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const statement = prepare.call(this, sql)
    if (/SELECT installation\.\*, assignment\.binding/.test(sql)) {
      lookups.push({ sql, read: t.mock.method(statement, 'all') })
    }
    if (/FROM installation AS i[\s\S]+WHERE i\.active = 1\s*$/.test(sql)) {
      fullReads.push(t.mock.method(statement, 'all'))
    }
    return statement
  })
  const fleet = fixture(t)
  const registry = fleet.open()
  registry.me(admin)
  assert.deepEqual(queue(registry).items, [queueRow('a', 'new', 'report-delay', 2)])

  assert.equal(lookups.length, 1)
  assert.equal(fullReads.length, 1)
  assert.equal(fullReads[0].mock.callCount(), 1)
  assert.deepEqual(lookups[0].read.mock.calls.map(call => call.arguments), [['a'], ['b']])
  assert.equal(queueWithChanges(registry).items.length, 1)
  assert.deepEqual(lookups[0].read.mock.calls.map(call => call.arguments), [['a'], ['b'], ['a'], ['b']])
  assert.equal(fullReads[0].mock.callCount(), 1)
  fleet.inspect(db => {
    const index = db.prepare('PRAGMA index_info(assignment_site_id)').all()
    assert.deepEqual(index.map(column => column.name), ['site', 'id'])
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + lookups[0].sql).all('a').map(row => row.detail)
    assert.match(plan.join('\n'), /SEARCH assignment USING INDEX assignment_site_id \(site=\?\)/)
    assert.match(plan.join('\n'), /SEARCH installation USING INDEX .+ \(id=\?\)/)
    assert.doesNotMatch(plan.join('\n'), /SCAN (?:assignment|installation)\b/)
  })
})
