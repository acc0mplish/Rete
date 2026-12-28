import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const issuer = 'https://localhost:9445'
const admin = { id: 'admin', issuer, subject: 'first-admin', role: 'admin', sites: ['s1'] }
const other = { ...admin, id: 'other', subject: 'second-admin' }
const viewer = { ...admin, id: 'viewer', subject: 'read-only-viewer', role: 'viewer' }

test('preview audits one row per successful request with only actor and preview metadata', t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-preview-audit-scope-'))
  const db = join(directory, 'fleet.sqlite')
  const devices = Array.from({ length: 101 }, (_, index) => ({
    id: `audit-pc-${index + 1}`, name: 'Office', site: 's1', generation: 1,
    fingerprint: index.toString(16).padStart(64, '0'),
  }))
  let registry
  let reader
  t.after(() => {
    reader?.close()
    registry?.close()
    rmSync(directory, { force: true, recursive: true })
  })
  registry = createRegistry({
    db, devices, members: [admin, other, viewer], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }],
  })
  reader = new DatabaseSync(db, { readOnly: true })
  const audit = reader.prepare('SELECT * FROM policy_preview_audit')
  const rows = () => audit.all().map(row => ({ ...row }))
  assert.deepEqual(rows(), [])

  const target = id => ({ id, editVersion: registry.detail(admin, id).device.editVersion })
  const first = target(devices[0].id)
  registry.assign(admin, { targets: [first], changes: { group: 'Private group' } })
  const detail = registry.detail(admin, first.id).device
  const targets = devices.map(({ id }) => target(id))
  const body = {
    module: 'terminal', organization: 'allow',
    group: { id: detail.group.id, action: 'approval_required' },
    device: { id: first.id, action: 'deny' },
    targets: targets.slice(0, 100),
  }
  assert.equal(registry.previewPolicy(admin, body).items.length, 100)
  const expected = {
    organization_id: 'org', actor_hash: actorHash(admin), recorded_at: new Date(now).toISOString(),
    module: 'terminal', target_count: 100, observation_requested: 0, observed_count: 0,
  }
  assert.deepEqual(rows(), [expected])

  for (const [actor, request, error] of [
    [admin, { ...body, targets: [...body.targets, targets[100]] }, { status: 400, code: 'invalid-preview' }],
    [viewer, body, { status: 403, code: 'forbidden' }],
    [admin, { ...body, targets: [first] }, { status: 409, code: 'stale-preview' }],
    [admin, { ...body, targets: [{ ...first, id: 'missing-pc' }] }, { status: 404, code: 'not-found' }],
  ]) {
    assert.throws(() => registry.previewPolicy(actor, request), error)
    assert.deepEqual(rows(), [expected])
  }

  assert.equal(registry.previewPolicy(other, body).items.length, 100)
  assert.notEqual(actorHash(other), expected.actor_hash)
  assert.deepEqual(rows().sort((a, b) => a.actor_hash.localeCompare(b.actor_hash)),
    [expected, { ...expected, actor_hash: actorHash(other) }]
      .sort((a, b) => a.actor_hash.localeCompare(b.actor_hash)))
})
