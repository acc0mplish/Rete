import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const epoch = Date.parse('2026-01-01T00:00:00.000Z')
const minute = 60_000
const timestamp = offset => new Date(epoch + offset).toISOString()
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const peer = { ...admin, id: 'peer', subject: 'peer' }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const sites = ['a', 'b'].map(id => ({ id, label: id.toUpperCase() }))
const devices = ['a', 'a', 'b'].map((site, index) => ({
  id: `pc${index}`, name: `PC ${index}`, site, generation: 1,
  fingerprint: String(index + 1).repeat(64),
}))
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-review-history-'))
  const db = join(directory, 'fleet.sqlite')
  const registries = []
  t.after(() => {
    for (const registry of registries) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function open(overrides) {
    const registry = createRegistry({
      db, organization: { id: 'org', label: 'Org' },
      members: [admin, peer, viewer], sites, devices, ...overrides,
    })
    registries.push(registry)
    return registry
  }

  function sql(operation) {
    const connection = new DatabaseSync(db)
    try {
      return operation(connection)
    } finally {
      connection.close()
    }
  }

  const registry = open()
  const time = offset => t.mock.timers.setTime(epoch + offset)
  return {
    registry, open, time,
    observeUntil(end, start = 0) {
      for (let offset = start; offset <= end; offset += 3 * minute) {
        time(offset)
        registry.siteReviewQueue(offset === start ? admin : peer, new URLSearchParams(), true, true)
      }
    },
    tamper: statement => sql(connection => connection.exec(statement)),
    snapshot: () => sql(connection => [
      'site_review_observation', 'site_review_escalation_audit', 'site_review', 'site_review_audit',
    ].map(table => connection.prepare(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all())),
  }
}

function write(registry, action, member = admin, includeHistory = true) {
  const { revision } = registry.siteReview(member, 'a')
  return registry.reviewSite(member, 'a', { action, revision }, includeHistory)
}

test('projects actual stage timestamps with acknowledgment and claim after observation stops', t => {
  const f = fixture(t)
  const { registry } = f
  f.observeUntil(60 * minute)
  const history = {
    observedAt: timestamp(0), reviewAt: timestamp(15 * minute), priorityAt: timestamp(60 * minute),
  }
  f.time(61 * minute)
  const before = f.snapshot()
  const legacy = registry.siteReview(admin, 'a')
  assert.deepEqual(registry.siteReview(peer, 'a', true), { ...legacy, history })
  assert.deepEqual(f.snapshot(), before)

  const acknowledged = write(registry, 'acknowledge')
  assert.deepEqual(acknowledged, { ...registry.siteReview(admin, 'a'), history })
  assert.equal(acknowledged.acknowledgedAt, timestamp(61 * minute))
  f.observeUntil(62 * minute, 62 * minute)
  assert.deepEqual(f.snapshot()[0].map(row => row.site), ['b'])

  f.time(63 * minute)
  const claimed = write(registry, 'claim', peer)
  assert.deepEqual(claimed, { ...registry.siteReview(peer, 'a'), history })
  assert.equal(claimed.acknowledgedAt, timestamp(61 * minute))
  assert.equal(claimed.claimedAt, timestamp(63 * minute))
  assert.equal(claimed.owner, peer.id)
  assert.deepEqual(registry.siteReview(admin, 'a', true), claimed)
})

test('selects latest inserted round across clock reversal, including review time before observation', t => {
  const f = fixture(t)
  const { registry } = f
  f.observeUntil(60 * minute)
  f.observeUntil(3 * minute, 3 * minute)
  const history = { observedAt: timestamp(3 * minute), reviewAt: null, priorityAt: null }
  assert.deepEqual(registry.siteReview(admin, 'a', true).history, history)

  f.time(minute)
  const acknowledged = write(registry, 'acknowledge')
  assert.equal(acknowledged.acknowledgedAt, timestamp(minute))
  assert.deepEqual(acknowledged.history, history)
  f.observeUntil(minute, minute)
  assert.deepEqual(registry.siteReview(peer, 'a', true).history, history)
})

test('excludes prior diagnostic basis and the other site while the new basis has no round', t => {
  const f = fixture(t)
  const { registry } = f
  f.observeUntil(15 * minute)
  const device = devices[0]
  const oldRevision = registry.siteReview(admin, 'a').revision
  f.time(16 * minute)
  registry.report(device.fingerprint, {
    id: device.id, generation: device.generation, sequence: 1, os: 'linux', version: '1.0.0',
  })
  const before = f.snapshot()
  const updated = registry.siteReview(admin, 'a', true)
  assert.notEqual(updated.revision, oldRevision)
  assert.equal(updated.affected, 1)
  assert.equal(updated.history, null)
  assert.deepEqual(registry.siteReview(admin, 'b', true).history, {
    observedAt: timestamp(0), reviewAt: timestamp(15 * minute), priorityAt: null,
  })
  assert.deepEqual(f.snapshot(), before)

  f.observeUntil(16 * minute, 16 * minute)
  assert.deepEqual(registry.siteReview(admin, 'a', true).history, {
    observedAt: timestamp(16 * minute), reviewAt: null, priorityAt: null,
  })
})

test('unrequested history stays absent and opted-in reviews without records return null', t => {
  const f = fixture(t)
  const { registry } = f
  const legacy = registry.siteReview(admin, 'a')
  assert.equal(Object.hasOwn(legacy, 'history'), false)
  assert.deepEqual(registry.siteReview(admin, 'a', false), legacy)
  assert.deepEqual(registry.siteReview(admin, 'a', true), { ...legacy, history: null })
  const acknowledged = registry.reviewSite(admin, 'a', { action: 'acknowledge', revision: legacy.revision })
  assert.equal(Object.hasOwn(acknowledged, 'history'), false)
  assert.deepEqual(write(registry, 'acknowledge'), { ...acknowledged, history: null })
  assert.deepEqual(write(registry, 'claim', peer), { ...registry.siteReview(admin, 'a'), history: null })
  assert.deepEqual(f.snapshot().slice(0, 2), [[], []])
})

test('history reads and writes reject viewers and an administrator replaced in SQLite', t => {
  const f = fixture(t)
  const { registry } = f
  f.observeUntil(0)
  const replacement = { ...peer, subject: 'replacement' }
  const current = f.open({ members: [admin, replacement, viewer] })
  const body = { action: 'acknowledge', revision: registry.siteReview(admin, 'a').revision }
  const before = f.snapshot()
  for (const member of [viewer, peer]) {
    assert.throws(() => registry.siteReview(member, 'a', true), { status: 403 })
    assert.throws(() => registry.reviewSite(member, 'a', body, true), { status: 403 })
  }
  assert.deepEqual(f.snapshot(), before)
  assert.deepEqual(current.siteReview(replacement, 'a', true).history, {
    observedAt: timestamp(0), reviewAt: null, priorityAt: null,
  })
})

const stageAudit = 'site_review_escalation_audit'
const observation = 'site_review_observation'

for (const [label, tampering] of [
  ['latest audit row starts a different round without observing', `
    INSERT INTO ${stageAudit} (site, basis, since, level, recorded_at, actor_hash, observation_id)
    SELECT site, basis, since, level, recorded_at, actor_hash, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    FROM ${stageAudit} WHERE site = 'a' AND level = 'priority';
    DELETE FROM ${observation} WHERE site = 'a';
  `],
  ['latest round has a different ID from the current observation', `
    UPDATE ${stageAudit} SET observation_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' WHERE site = 'a';
  `],
  ['current observation has a missing final stage', `
    DELETE FROM ${stageAudit} WHERE site = 'a' AND level = 'priority';
  `],
  ['historical round skips the intermediate stage', `
    DELETE FROM ${observation} WHERE site = 'a';
    DELETE FROM ${stageAudit} WHERE site = 'a' AND level = 'review';
  `],
  ['selected round contains a stage attributed to another site', `
    UPDATE ${stageAudit} SET site = 'b' WHERE site = 'a' AND level = 'review';
  `],
  ['current observation is missing its entire audit', `
    DELETE FROM ${stageAudit} WHERE site = 'a';
  `],
  ['current observation timestamp precedes the last stage', `
    UPDATE ${observation} SET last_seen = '${timestamp(60 * minute - 1)}' WHERE site = 'a';
  `],
  ['stage timestamp has a noncanonical format', `
    UPDATE ${stageAudit} SET recorded_at = '2026-01-01T00:15:00Z' WHERE site = 'a' AND level = 'review';
  `],
  ['stage actor hash has an invalid format', `
    UPDATE ${stageAudit} SET actor_hash = 'synthetic-invalid' WHERE site = 'a' AND level = 'review';
  `],
  ...[['review', 15], ['priority', 60]].flatMap(([level, threshold]) =>
    [[threshold * minute - 1, 'before threshold'], [(threshold + 3) * minute, 'at excluded upper bound']]
      .map(([offset, edge]) => [`${level} timestamp ${edge}`, `
        DELETE FROM ${observation} WHERE site = 'a';
        UPDATE ${stageAudit} SET recorded_at = '${timestamp(offset)}' WHERE site = 'a' AND level = '${level}';
      `])),
]) {
  test(`rejects detectable corruption when ${label} and preserves review writes`, t => {
    const f = fixture(t)
    const { registry } = f
    f.observeUntil(60 * minute)
    f.tamper(tampering)
    const before = f.snapshot()
    assert.throws(() => registry.siteReview(admin, 'a', true), unavailable)
    assert.throws(() => write(registry, 'acknowledge'), unavailable)
    assert.deepEqual(f.snapshot(), before)

    assert.equal(Object.hasOwn(write(registry, 'acknowledge', admin, false), 'history'), false)
    const acknowledged = f.snapshot()
    assert.throws(() => write(registry, 'claim', peer), unavailable)
    assert.deepEqual(f.snapshot(), acknowledged)
  })
}

test('projects the selected round despite unrelated damage in an older round', t => {
  const f = fixture(t)
  const { registry } = f
  f.observeUntil(15 * minute)
  f.observeUntil(19 * minute, 19 * minute)
  f.tamper(`
    DELETE FROM ${stageAudit} WHERE site = 'a' AND level = 'observing' AND since = '${timestamp(0)}';
  `)
  assert.deepEqual(registry.siteReview(admin, 'a', true).history, {
    observedAt: timestamp(19 * minute), reviewAt: null, priorityAt: null,
  })
})
