import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  admin, device, fixture, iso, observation, read, rollout, row, time,
} from './tests/trust-rollout-fixture.mjs'

test('trust rollout persists only observation classification and minimal admin read audit', t => {
  const installed = device('storage-fixture-device', 1)
  const f = fixture(t, [installed])
  const registry = f.open()
  const observationTable = 'trust_rollout_observation'
  const auditTable = 'trust_rollout_read_audit'
  const columns = table => f.db.prepare(
    'SELECT name FROM pragma_table_xinfo(?) ORDER BY cid',
  ).all(table).map(column => column.name)
  const rows = table => f.rows(table).map(saved => ({ ...saved }))
  function assertSchema() {
    assert.deepEqual(columns(observationTable), [
      'binding', 'id', 'generation', 'site', 'revision', 'sequence', 'received_at', 'status',
    ])
    assert.deepEqual(columns(auditTable), [
      'organization_id', 'actor_hash', 'role', 'recorded_at', 'revision', 'offset', 'returned_count',
    ])
  }

  assertSchema()
  assert.deepEqual(rows(observationTable), [])
  assert.deepEqual(rows(auditTable), [])

  // Supply the synthetic fingerprint and expiry that the mTLS listener passes to the registry.
  assert.deepEqual(registry.report(installed.fingerprint, {
    id: installed.id,
    generation: installed.generation,
    sequence: 1,
    os: 'linux',
    version: '1.0.0',
    trustObservation: observation('c'.repeat(32)),
  }, iso(time + 86_400_000)), { accepted: true })

  const { binding } = f.db.prepare('SELECT binding FROM assignment WHERE id = ?').get(installed.id)
  const expectedObservation = {
    binding,
    id: installed.id,
    generation: installed.generation,
    site: installed.site,
    revision: rollout.revision,
    sequence: 1,
    received_at: iso(),
    status: 'unexpected',
  }
  // Full rows and schema also catch added key or session, screen, and file payload storage.
  assert.deepEqual(rows(observationTable), [expectedObservation])
  assert.deepEqual(rows(auditTable), [])

  const query = new URLSearchParams({ device: installed.id }).toString()
  const actorHash = createHash('sha256')
    .update(JSON.stringify([admin.issuer, admin.subject, admin.id])).digest('hex')
  const expectedAudit = {
    organization_id: rollout.organizationId,
    actor_hash: actorHash,
    role: 'admin',
    recorded_at: iso(),
    revision: rollout.revision,
    offset: 0,
    returned_count: 1,
  }
  function assertAdminRead(handle, asOf) {
    assert.deepEqual(read(handle, query, admin), {
      scopeRevision: handle.me(admin).scopeRevision,
      asOf,
      revision: rollout.revision,
      counts: { target: 0, previous: 0, unexpected: 1, unreported: 0, stale: 0, suspended: 0, outage: 0 },
      total: 1,
      offset: 0,
      items: [row(installed, 'unexpected', iso())],
      device: installed.id,
      matched: 1,
    })
  }

  assertAdminRead(registry, iso())
  assert.deepEqual(rows(auditTable), [expectedAudit])

  registry.close()
  // The fixture retains this handle and calls close again during cleanup.
  registry.close = () => {}
  const reopened = f.open()
  assertSchema()
  assert.deepEqual(rows(observationTable), [expectedObservation])
  assert.deepEqual(rows(auditTable), [expectedAudit])

  f.clock(time + 1)
  assertAdminRead(reopened, iso(time + 1))
  assert.deepEqual(rows(observationTable), [expectedObservation])
  assert.deepEqual(rows(auditTable), [
    expectedAudit,
    { ...expectedAudit, recorded_at: iso(time + 1) },
  ])
})
