import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const issuer = 'https://localhost:9445'
const admin = { id: 'admin', issuer, subject: 'admin', role: 'admin', sites: ['s1'] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer' }
const organization = { id: 'org', label: 'Organization' }
const devices = [
  { id: 'pc1', name: 'First', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) },
  { id: 'pc2', name: 'Second', site: 's1', generation: 2, fingerprint: 'b'.repeat(64) },
]
const observation = { version: 2, local: 'deny', effective: 'deny' }

function fixture(t) {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const recordedAt = new Date(now).toISOString()
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-preview-binding-'))
  const path = join(directory, 'fleet.sqlite')
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db: path, devices, members: [admin, viewer], organization,
    sites: [{ id: 's1', label: 'Seoul' }],
  })
  db = new DatabaseSync(path)
  const targets = devices.map(({ id, generation, fingerprint }) => {
    registry.report(fingerprint, {
      id, generation, sequence: 1, os: 'linux', version: '1.2.3',
      policyObservation: { terminal: observation },
    })
    return { id, editVersion: registry.detail(admin, id).device.editVersion }
  })
  const body = { module: 'terminal', organization: 'allow', group: null, device: null, targets }
  const audit = db.prepare('SELECT * FROM policy_preview_audit ORDER BY rowid')
  return {
    db, body, recordedAt,
    preview: (includeObservation, actor = admin, draft = body) =>
      registry.previewPolicy(actor, draft, includeObservation),
    audits: () => audit.all().map(row => ({ ...row })),
  }
}

const faults = [
  ['changed organization',
    "UPDATE organization SET id = 'other-org' WHERE singleton = 1",
    "UPDATE organization SET id = 'org' WHERE singleton = 1", []],
  ['missing organization',
    'DELETE FROM organization WHERE singleton = 1',
    "INSERT INTO organization (singleton, id) VALUES (1, 'org')", []],
  ['missing certificate history for the second device',
    'DELETE FROM used_certificate WHERE fingerprint = ?',
    'INSERT INTO used_certificate (fingerprint) VALUES (?)', [devices[1].fingerprint]],
]

for (const [fault, damage, restore, parameters] of faults) {
  for (const includeObservation of [false, true]) {
    test(`preview rejects ${fault} and recovers (observation=${includeObservation})`, t => {
      const { db, body, recordedAt, preview, audits } = fixture(t)
      const healthy = preview(includeObservation)
      assert.deepEqual(healthy.items.map(({ id }) => id), body.targets.map(({ id }) => id))
      for (const item of healthy.items) {
        assert.equal(item.local, includeObservation ? observation.local : 'unknown')
        assert.equal(item.effective, includeObservation ? observation.effective : 'unknown')
        if (includeObservation) {
          assert.deepEqual(item.observation, { version: observation.version, receivedAt: recordedAt })
        } else {
          assert.equal(Object.hasOwn(item, 'observation'), false)
        }
      }
      const expectedAudit = {
        organization_id: organization.id, actor_hash: actorHash(admin), recorded_at: recordedAt,
        module: body.module, target_count: 2,
        observation_requested: Number(includeObservation), observed_count: includeObservation ? 2 : 0,
      }
      assert.deepEqual(audits(), [expectedAudit])

      assert.equal(db.prepare(damage).run(...parameters).changes, 1)
      const [first, second] = body.targets
      for (const [actor, draft, error] of [
        [viewer, { ...body, targets: [] }, { status: 403, code: 'forbidden' }],
        [viewer, body, { status: 403, code: 'forbidden' }],
        [admin, { ...body, targets: [first, first] }, { status: 400, code: 'invalid-preview' }],
        [admin, { ...body, targets: [first, second, { ...first, id: 'missing' }] },
          { status: 404, code: 'not-found' }],
        [admin, body, { status: 503, code: 'unavailable' }],
      ]) {
        assert.throws(() => preview(includeObservation, actor, draft), error)
        assert.deepEqual(audits(), [expectedAudit])
      }

      assert.equal(db.prepare(restore).run(...parameters).changes, 1)
      assert.deepEqual(preview(includeObservation), healthy)
      assert.deepEqual(audits(), [expectedAudit, expectedAudit])
    })
  }
}
