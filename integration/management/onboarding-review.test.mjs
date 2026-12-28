import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: ['s1'] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v' }
const asset = (id, site = 's1') => ({ id, name: `Planned ${id}`, site })
const candidate = (id, key) => ({ id, spkiSha256: key.repeat(64) })
const expired = { status: 400, code: 'cursor-expired' }

function fixture(db, plannedAssets, enrollmentCandidates) {
  return createRegistry({
    db,
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer],
    devices: [{ id: 'pc-live', name: 'Registered', site: 's1', generation: 1, fingerprint: 'f'.repeat(64) }],
    plannedAssets,
    enrollmentCandidates,
    collectionOutages: [{ site: 's2', lastConfirmedAt: null }],
  })
}

function read(registry, review = 'all', filters = {}, member = admin) {
  return registry.onboarding(member, new URLSearchParams({
    stage: 'planned', collection: 'all', ...(review === null ? {} : { review }), ...filters,
  }))
}

function change(registry, id, action = 'approve') {
  const { revision, spkiSha256 } = registry.enrollmentReview(admin, id)
  return registry.enrollmentReview(admin, id, { action, revision, spkiSha256 })
}

test('review uses current SQLite state and returns only the state on each row', () => {
  const assets = [
    asset('pc-missing'), asset('pc-pending', 's2'), asset('pc-approved'),
    asset('pc-revoked', 's2'), asset('other'),
  ]
  const candidates = [candidate('pc-pending', 'a'), candidate('pc-approved', 'b'), candidate('pc-revoked', 'c')]
  const registry = fixture(':memory:', assets, candidates)
  try {
    assert.equal(change(registry, 'pc-approved').state, 'approved')
    assert.equal(change(registry, 'pc-revoked').state, 'approved')
    assert.equal(change(registry, 'pc-revoked', 'revoke').state, 'revoked')
    const filters = { q: 'PC-' }
    const states = ['approved', 'missing', 'pending', 'revoked']
    const counts = {
      planned: { outage: 2, unflagged: 2 },
      awaiting: { outage: 0, unflagged: 1 },
      suspended: { outage: 0, unflagged: 0 },
    }
    const all = read(registry, 'all', filters)
    const legacy = read(registry, null, filters)
    assert.deepEqual(legacy.items, states.map(reviewState => {
      const expected = assets.find(row => row.id === `pc-${reviewState}`)
      return {
        id: expected.id, name: expected.name, siteId: expected.site, generation: null,
        stage: 'planned', collectionOutage: expected.site === 's2',
      }
    }))
    assert.deepEqual(all, {
      ...legacy, total: 4, counts, nextCursor: null,
      items: legacy.items.map((item, index) => ({ ...item, reviewState: states[index] })),
    })
    for (const [index, state] of states.entries()) {
      assert.deepEqual(read(registry, state, filters), { ...all, total: 1, items: [all.items[index]] })
    }
    const scopedCounts = { ...counts, planned: { outage: 2, unflagged: 0 }, awaiting: { outage: 0, unflagged: 0 } }
    const intersection = { ...filters, site: 's2', collection: 'outage' }
    assert.deepEqual(read(registry, 'pending', intersection), {
      ...all, total: 1, counts: scopedCounts, items: [all.items[2]],
    })
    for (const [state, collection] of [['pending', 'unflagged'], ['approved', 'outage']]) {
      assert.deepEqual(read(registry, state, { ...intersection, collection }), {
        ...all, total: 0, counts: scopedCounts, items: [],
      })
    }
    assert.throws(() => read(registry, 'all', filters, viewer), { status: 403, code: 'forbidden' })
    assert.throws(() => read(registry, 'all', filters, null), { status: 401, code: 'unauthenticated' })
    for (const member of [admin, viewer]) {
      const session = registry.me(member)
      for (const key of ['enrollmentReviewSupported', 'onboardingReviewSupported']) {
        assert.equal(Object.hasOwn(session, key), member === admin)
        if (member === admin) assert.equal(session[key], true)
      }
    }
  } finally {
    registry.close()
  }
})

test('review cursors bind query and changes beyond the current page', () => {
  const assets = Array.from({ length: 21 }, (_, index) => asset(`plan-${String(index).padStart(2, '0')}`))
  const last = assets.at(-1)
  const registry = fixture(':memory:', assets, [candidate(last.id, 'a')])
  try {
    const page = read(registry)
    const cursor = page.nextCursor
    assert.equal(page.total, 21)
    assert.deepEqual(page.items.map(row => row.id), assets.slice(0, 20).map(row => row.id))
    assert.ok(cursor)
    const next = read(registry, 'all', { cursor })
    assert.equal(next.total, 21)
    assert.deepEqual(next.counts, page.counts)
    assert.deepEqual(next.items.map(row => [row.id, row.reviewState]), [[last.id, 'pending']])
    assert.equal(next.nextCursor, null)
    for (const [review, filters] of [
      [null, {}], ['missing', {}], ['all', { collection: 'unflagged' }], ['all', { site: 's1' }],
      ['all', { q: 'plan-' }],
    ]) {
      assert.throws(() => read(registry, review, { ...filters, cursor }), expired)
    }
    const approved = change(registry, last.id)
    assert.equal(approved.state, 'approved')
    assert.throws(() => read(registry, 'all', { cursor }), expired)
    const refreshed = read(registry)
    assert.ok(refreshed.nextCursor)
    assert.deepEqual(read(registry, 'all', { cursor: refreshed.nextCursor }).items,
      [{ ...next.items[0], reviewState: 'approved' }])
  } finally {
    registry.close()
  }
})

test('a revoked fingerprint stays revoked when reassigned to a planned asset at another site', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-onboarding-review-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'registry.sqlite')
  const first = asset('old')
  const next = asset('new', 's2')
  const previous = fixture(db, [first], [candidate(first.id, 'a')])
  try {
    change(previous, first.id)
    assert.equal(change(previous, first.id, 'revoke').state, 'revoked')
  } finally {
    previous.close()
  }
  const registry = fixture(db, [next], [candidate(next.id, 'a')])
  try {
    const page = read(registry, 'revoked', { site: 's2' })
    assert.equal(page.total, 1)
    assert.deepEqual(page.items, [{
      id: next.id, name: next.name, siteId: 's2', generation: null,
      stage: 'planned', collectionOutage: true, reviewState: 'revoked',
    }])
    assert.equal(read(registry, 'pending').total, 0)
    assert.equal(registry.enrollmentReview(admin, next.id).state, 'revoked')
    const disabled = fixture(db, [next], [])
    try {
      const session = disabled.me(admin)
      assert.equal(Object.hasOwn(session, 'enrollmentReviewSupported'), false)
      assert.equal(Object.hasOwn(session, 'onboardingReviewSupported'), false)
      assert.equal(read(disabled, 'missing').total, 1)
      assert.throws(() => read(registry, 'all', { site: 's2' }), {
        status: 409, code: 'stale-enrollment-review',
      })
      assert.equal(read(registry, 'all', { site: 's1' }).total, 0)
    } finally {
      disabled.close()
    }
  } finally {
    registry.close()
  }
})
