import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const asOf = '2026-01-01T00:00:00.000Z'
const admin = {
  id: 'admin', issuer: 'https://localhost:9445', subject: 'admin', role: 'admin', sites: ['s1', 's2'],
}
const sites = admin.sites.map(id => ({ id, label: id }))
const devices = sites.map(({ id }, index) => ({
  id: `pc${index + 1}`, name: 'Office', site: id,
  generation: index + 1, fingerprint: String(index + 1).repeat(64),
}))
const observations = [
  { version: 2, local: 'deny', effective: 'deny' },
  { version: 3, local: 'allow', effective: 'approval_required' },
]

function fixture(t, configured = false) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-preview-outage-'))
  let registry
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const db = join(directory, 'registry.sqlite')
  registry = createRegistry({
    db, sites, devices, members: [admin], organization: { id: 'org', label: 'Organization' },
    collectionOutages: configured ? [{ site: 's1', lastConfirmedAt: null }] : [],
  })
  sql = new DatabaseSync(db)
  const targets = devices.map(({ id, generation, fingerprint }, index) => {
    registry.report(fingerprint, {
      id, generation, sequence: 1, os: 'linux', version: '1.2.3',
      policyObservation: { terminal: observations[index] },
    })
    return { id, editVersion: registry.detail(admin, id).device.editVersion }
  })
  const body = { module: 'terminal', organization: 'allow', group: null, device: null, targets }

  return {
    sql,
    preview: includeObservation => registry.previewPolicy(admin, body, includeObservation),
    expected: observedIds => ({
      scopeRevision: registry.me(admin).scopeRevision, module: body.module,
      items: devices.map(({ id, generation }, index) => {
        const { version, local, effective } = observations[index]
        const observed = observedIds.includes(id)
        return {
          id, generation, groupId: null, organization: 'allow', group: null, device: null,
          proposed: 'allow', conflict: false,
          local: observed ? local : 'unknown', effective: observed ? effective : 'unknown',
          ...(observed && { observation: { version, receivedAt: asOf } }),
        }
      }),
    }),
    audit: () => sql.prepare('SELECT * FROM policy_preview_audit ORDER BY rowid')
      .all().map(row => ({ ...row })),
    setActive: active => assert.equal(sql.prepare(
      'UPDATE site_review_outage SET active = ? WHERE site = ?',
    ).run(active, 's1').changes, 1),
  }
}

function auditRow(observation_requested, observed_count) {
  return {
    organization_id: 'org', actor_hash: actorHash(admin), recorded_at: asOf, module: 'terminal',
    target_count: devices.length, observation_requested, observed_count,
  }
}

test('policy preview follows live outage activation and clearance for only the affected site', t => {
  const f = fixture(t)
  assert.deepEqual(f.preview(true), f.expected(['pc1', 'pc2']))
  f.setActive(1)
  assert.deepEqual(f.preview(true), f.expected(['pc2']))
  f.setActive(0)
  assert.deepEqual(f.preview(true), f.expected(['pc1', 'pc2']))
  assert.deepEqual(f.audit(), [auditRow(1, 2), auditRow(1, 1), auditRow(1, 2)])
})

test('configured outage suppresses observations even when the database flag is clear', t => {
  const f = fixture(t, true)
  assert.deepEqual(f.preview(true), f.expected(['pc2']))
  f.setActive(0)
  assert.deepEqual(f.preview(true), f.expected(['pc2']))
  assert.deepEqual(f.audit(), [auditRow(1, 1), auditRow(1, 1)])
})

for (const configured of [false, true]) {
  for (const damage of ['missing', 'invalid']) {
    test(`observed preview rejects a ${damage} outage row with configured outage ${configured}`, t => {
      const f = fixture(t, configured)
      const expected = f.expected(configured ? ['pc2'] : ['pc1', 'pc2'])
      const row = f.sql.prepare('SELECT * FROM site_review_outage WHERE site = ?').get('s1')
      assert.deepEqual(f.preview(true), expected)
      if (damage === 'missing') {
        assert.equal(f.sql.prepare('DELETE FROM site_review_outage WHERE site = ?').run('s1').changes, 1)
      } else {
        f.sql.exec('PRAGMA ignore_check_constraints = ON')
        try {
          f.setActive(2)
        } finally {
          f.sql.exec('PRAGMA ignore_check_constraints = OFF')
        }
      }

      const before = [auditRow(1, configured ? 1 : 2)]
      assert.throws(() => f.preview(true), { status: 503, code: 'unavailable' })
      assert.deepEqual(f.audit(), before)
      assert.deepEqual(f.preview(false), f.expected([]))
      assert.deepEqual(f.audit(), [...before, auditRow(0, 0)])

      if (damage === 'missing') {
        f.sql.prepare('INSERT INTO site_review_outage (site, active, last_confirmed_at, generation) VALUES (?, ?, ?, ?)')
          .run(row.site, row.active, row.last_confirmed_at, row.generation)
      } else {
        f.setActive(row.active)
      }
      assert.deepEqual(f.preview(true), expected)
      assert.deepEqual(f.audit(), [...before, auditRow(0, 0), ...before])
    })
  }
}

test('ordinary policy preview works without the outage table and exposes no observations', t => {
  const f = fixture(t)
  const expected = f.expected([])
  f.sql.exec('DROP TABLE site_review_outage')
  assert.deepEqual(f.preview(), expected)
  assert.deepEqual(f.audit(), [auditRow(0, 0)])
})
