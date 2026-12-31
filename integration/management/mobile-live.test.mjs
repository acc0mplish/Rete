import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  createMobileLive, mobileReportsEnabled, reconcileMobileLive,
} from './registry/mobile-live.mjs'

function setup(now = 1_000) {
  const db = new DatabaseSync(':memory:')
  const clock = { now }
  const live = createMobileLive({ db, organizationId: 'org', clock: () => clock.now })
  const saved = { id: 'device-1', generation: 2, site: 'site-a', report_suspended: 0 }
  return { db, clock, live, saved }
}

const common = {
  organizationId: 'org', siteId: 'site-a', deviceId: 'device-1', generation: 2,
  observationEpoch: 1, sequence: 1, platform: 'android', role: 'controller',
}
const androidShare = {
  ...common, role: 'share', shareGeneration: 1, phase: 'sharing',
  resumed: true, accessibility: 'enabled',
}
const iosShare = {
  ...common, platform: 'ios', role: 'share', shareGeneration: 1, phase: 'running',
}

function rejects(operation, status, code) {
  assert.throws(operation, error => error.status === status && error.code === code)
}

test('mobileReportsEnabled requires explicit opt-in', () => {
  assert.equal(mobileReportsEnabled({ RETE_MOBILE_REPORTS: '1' }), true)
  for (const env of [{}, { RETE_MOBILE_REPORTS: '0' }, { RETE_MOBILE_REPORTS: 'true' },
    { RETE_MOBILE_REPORTS: '' }]) {
    assert.equal(mobileReportsEnabled(env), false)
  }
})

test('accepts a valid controller sample and projects it when current', () => {
  const { live, saved, clock } = setup()
  assert.deepEqual(live.ingest(saved, { ...common }), { accepted: true })
  const role = live.read(saved)
  assert.equal(role.role, 'controller')
  assert.equal(role.display, 'not-applicable')
  assert.equal(role.input, 'not-applicable')
  assert.equal(role.lastSeenAt, 1_000)
  assert.equal(role.delayed, false)
  assert.equal(Object.isFrozen(role), true)
  assert.equal(live.read(saved, 11_000).delayed, true)

  clock.now = 1_500
  assert.deepEqual(live.ingest(saved, { ...common, sequence: 2 }), { accepted: true })
  assert.equal(live.read(saved).lastSeenAt, 1_500)
})

test('rejects invalid reports and mismatched trusted bindings', () => {
  const { live, saved } = setup()
  rejects(() => live.ingest(saved, { ...common, extra: true }), 400, 'invalid-report')
  rejects(() => live.ingest(saved, { ...common, sequence: 0 }), 400, 'invalid-report')
  rejects(() => live.ingest(saved, { ...common, role: 'share' }), 400, 'invalid-report')
  rejects(() => live.ingest(saved, { ...common, organizationId: 'other' }), 403, 'forbidden')
  rejects(() => live.ingest(saved, { ...common, siteId: 'site-b' }), 403, 'forbidden')
  rejects(() => live.ingest(saved, { ...common, deviceId: 'device-2' }), 403, 'forbidden')
  rejects(() => live.ingest(saved, { ...common, generation: 3 }), 403, 'forbidden')
  rejects(() => live.ingest({ ...saved, report_suspended: 1 }, { ...common }), 403, 'forbidden')
})

test('enforces sequence, epoch and no older approval takeover', () => {
  const { live, saved } = setup()
  live.ingest(saved, { ...common, observationEpoch: 5, sequence: 10 })
  rejects(() => live.ingest(saved, { ...common, observationEpoch: 5, sequence: 10 }), 409, 'stale-mobile-report')
  rejects(() => live.ingest(saved, { ...common, observationEpoch: 5, sequence: 9 }), 409, 'stale-mobile-report')
  rejects(() => live.ingest(saved, { ...common, observationEpoch: 4, sequence: 100 }), 409, 'stale-mobile-report')
  assert.equal(live.read(saved).observationEpoch, 5)
  assert.equal(live.read(saved).sequence, 10)

  // A renewed approval epoch resets the sequence but still cannot move backwards.
  live.ingest(saved, { ...common, observationEpoch: 6, sequence: 1 })
  const role = live.read(saved)
  assert.equal(role.observationEpoch, 6)
  assert.equal(role.sequence, 1)
  rejects(() => live.ingest(saved, { ...common, observationEpoch: 5, sequence: 11 }), 409, 'stale-mobile-report')
})

test('locks platform and role within an observation epoch', () => {
  const { live, saved } = setup()
  live.ingest(saved, { ...common })
  rejects(() => live.ingest(saved, { ...androidShare, sequence: 2 }), 409, 'stale-mobile-report')
})

test('projects Android share readiness without granting input', () => {
  const { live, saved } = setup()
  live.ingest(saved, { ...androidShare })
  const role = live.read(saved)
  assert.deepEqual({ ...role }, {
    organizationId: 'org', siteId: 'site-a', deviceId: 'device-1', generation: 2,
    observationEpoch: 1, sequence: 1, platform: 'android', role: 'share',
    display: 'active', input: 'enabled', lastSeenAt: 1_000, delayed: false,
  })
  assert.equal(live.read(saved, 10_999).delayed, false)
  assert.equal(live.read(saved, 11_000).display, 'stale')
  assert.equal(live.read(saved, 11_000).input, 'unknown')
})

test('enforces share generation fences and terminal stop across epochs', () => {
  const { live, saved } = setup()
  live.ingest(saved, { ...androidShare })
  live.ingest(saved, { ...androidShare, sequence: 2, phase: 'stopped' })
  rejects(() => live.ingest(saved, { ...androidShare, sequence: 3 }), 409, 'stale-mobile-report')
  rejects(() => live.ingest(saved, { ...androidShare, observationEpoch: 2, sequence: 1 }), 409, 'stale-mobile-report')
  live.ingest(saved, { ...androidShare, observationEpoch: 2, sequence: 1, shareGeneration: 2 })
  live.ingest(saved, { ...androidShare, observationEpoch: 2, sequence: 2, shareGeneration: 3 })
  rejects(() => live.ingest(saved, { ...androidShare, observationEpoch: 2, sequence: 3,
    shareGeneration: 2 }), 409, 'stale-mobile-report')
  live.ingest(saved, { ...androidShare, observationEpoch: 2, sequence: 3, shareGeneration: 3, phase: 'stopped' })
  rejects(() => live.ingest(saved, { ...androidShare, observationEpoch: 3, sequence: 1,
    shareGeneration: 3 }), 409, 'stale-mobile-report')
  live.ingest(saved, { ...androidShare, observationEpoch: 3, sequence: 1, shareGeneration: 4 })
})

test('projects iOS share as view-only and stale after six seconds', () => {
  const { live, saved } = setup()
  live.ingest(saved, { ...iosShare })
  const fresh = live.read(saved, 1_000)
  assert.equal(fresh.display, 'active')
  assert.equal(fresh.input, 'view-only')
  assert.equal(fresh.delayed, false)
  const stale = live.read(saved, 7_000)
  assert.equal(stale.display, 'stale')
  assert.equal(stale.input, 'view-only')
  assert.equal(stale.delayed, true)
  assert.equal(stale.lastSeenAt, 1_000)
})

test('suppresses observation for suspended, missing or mismatched devices', () => {
  const { live, saved } = setup()
  assert.equal(live.read(saved), null)
  live.ingest(saved, { ...common })
  assert.notEqual(live.read(saved), null)
  assert.equal(live.read({ ...saved, report_suspended: 1 }), null)
  assert.equal(live.read({ ...saved, generation: 3 }), null)
  assert.equal(live.read({ ...saved, site: 'site-b' }), null)
  assert.equal(live.read({ ...saved, id: 'device-2' }), null)
  assert.equal(live.read(saved, Number.NaN), null)
})

test('reconcile keeps only samples matching current active bindings', () => {
  const { db, live, saved } = setup()
  live.ingest(saved, { ...common })
  const second = { ...saved, id: 'device-2' }
  live.ingest(second, { ...common, deviceId: 'device-2' })
  db.exec(`
    CREATE TABLE installation (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, active INTEGER NOT NULL);
    CREATE TABLE assignment (id TEXT NOT NULL, generation INTEGER NOT NULL, site TEXT NOT NULL);
  `)
  db.prepare('INSERT INTO installation VALUES (?, ?, 1)').run('device-1', 2)
  db.prepare('INSERT INTO assignment VALUES (?, ?, ?)').run('device-1', 2, 'site-a')
  reconcileMobileLive(db, 'org')
  assert.notEqual(live.read(saved), null)
  assert.equal(live.read(second), null)

  db.prepare('UPDATE assignment SET site = ? WHERE id = ?').run('site-b', 'device-1')
  reconcileMobileLive(db, 'org')
  assert.equal(live.read(saved), null)
})
