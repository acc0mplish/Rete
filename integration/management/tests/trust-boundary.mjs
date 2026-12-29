import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../registry.mjs'
import { openTrustEvidence } from '../trust-evidence.mjs'
import { openTrustRevocationStore } from '../trust-revocation-store.mjs'
import { createTrustRotation } from '../trust-rotation.mjs'
import { admin, device, iso, rollout, time, viewer } from './trust-rollout-fixture.mjs'

export const payloads = {
  sessionKey: 'synthetic-session-key-prd-581',
  screen: 'synthetic-screen-body-prd-581',
  fileContent: 'synthetic-file-body-prd-581',
}
export const expiresAt = iso(time + 86_400_000)
export const first = { ...device('boundary-a', 1), relayPool: 20 }
export const second = { ...device('boundary-b', 2, 's2'), relayPool: 21 }
export const next = {
  organizationId: rollout.organizationId, revision: rollout.revision + 1,
  previousKeyId: rollout.targetKeyId, targetKeyId: 'c'.repeat(32),
}
export const retired = { ...next, retiredKeyIds: [rollout.previousKeyId] }
export const record = {
  organizationId: next.organizationId, revision: next.revision, revokedKeyId: rollout.previousKeyId,
}

export function reportBody(host, sequence, revision, keyId) {
  return {
    id: host.id, generation: host.generation, sequence, os: 'linux', version: '1.0.0',
    trustObservation: { organizationId: next.organizationId, revision, keyId },
    relayObservation: { pool: host.relayPool, status: host.site === 's1' ? 'ok' : 'failed' },
  }
}

function withDatabase(path, read) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function assertColumns(db, schema) {
  for (const [table, columns] of Object.entries(schema)) {
    const actual = db.prepare('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid').all(table)
    assert.deepEqual(actual.map(row => row.name), columns.split(' '), table)
  }
}

function assertNoPayloads(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()
  for (const { name } of tables) {
    const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
    rows.setReadBigInts(true)
    for (const row of rows.iterate()) {
      for (const value of Object.values(row)) {
        const content = value instanceof Uint8Array ? Buffer.from(value).toString() : String(value)
        for (const sentinel of Object.values(payloads)) {
          assert.equal(content.includes(sentinel), false, `unexpected payload in ${name}`)
        }
      }
    }
  }
}

export function setupBoundary(t) {
  t.mock.timers.enable({ apis: ['Date'], now: time })
  const directory = mkdtempSync(join(tmpdir(), 'rete-trust-boundary-'))
  const registryPath = join(directory, 'registry.sqlite')
  const organizationId = next.organizationId
  const evidencePath = join(directory, 'checkpoint.sqlite')
  const revocationPath = join(directory, 'revocations.sqlite')
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const evidence = openTrustEvidence(evidencePath, organizationId)
  try {
    assert.equal(evidence.append({ ...rollout, retiredKeyIds: [] }), true)
  } finally {
    evidence.close()
  }
  const store = openTrustRevocationStore(revocationPath, organizationId)
  try {
    for (const [field, value] of Object.entries(payloads)) {
      assert.throws(() => store.record({ ...record, [field]: value }), /Invalid trust revocation/)
    }
    assert.deepEqual(store.revocations(), [])
  } finally {
    store.close()
  }

  function open(trustRollout, devices = [first, second], dependencies = {}) {
    const registry = createRegistry({
      db: registryPath, organization: { id: organizationId, label: 'Synthetic fleet' },
      sites: ['s1', 's2'].map(id => ({ id, label: id })),
      members: [admin, viewer], devices, trustRollout,
    }, dependencies)
    registries.push(registry)
    return registry
  }

  return {
    open,
    query(sql) {
      return withDatabase(registryPath, db => db.prepare(sql).all().map(row => ({ ...row })))
    },
    advanceCheckpoint() {
      const writer = openTrustEvidence(evidencePath, organizationId)
      try {
        for (const [field, value] of Object.entries(payloads)) {
          assert.throws(() => writer.append({ ...retired, [field]: value }), /Invalid trust evidence/)
        }
        assert.equal(writer.append(retired), true)
      } finally {
        writer.close()
      }
    },
    openChecked(trustRollout = next, devices) {
      const reader = openTrustEvidence(evidencePath, organizationId)
      try {
        return open(trustRollout, devices, reader)
      } finally {
        reader.close()
      }
    },
    ledger() {
      const reader = openTrustRevocationStore(revocationPath, organizationId)
      try {
        return { revocations: reader.revocations(), confirmations: reader.confirmations() }
      } finally {
        reader.close()
      }
    },
    rotation() {
      return createTrustRotation({
        registryPath, evidencePath, revocationPath, organizationId,
        terminationIssuer: 'synthetic-prd-581',
        readTrustedTermination: expected => ({ ...expected }),
      })
    },
    assertStorage() {
      withDatabase(registryPath, db => {
        assertColumns(db, {
          installation: 'id generation fingerprint active sequence os version received_at',
          report_certificate: 'binding sequence received_at expires_at',
          relay_observation: 'binding sequence received_at pool status',
          trust_rollout_state: 'singleton organization_id startup active revision previous_key_id target_key_id',
          trust_rollout_observation: 'binding id generation site revision sequence received_at status',
          trust_rollout_read_audit: 'organization_id actor_hash role recorded_at revision offset returned_count',
        })
        assertNoPayloads(db)
      })
      withDatabase(evidencePath, db => {
        assertColumns(db, {
          trust_evidence_organization: 'singleton organization_id',
          trust_evidence: 'revision previous_key_id target_key_id retired_key_ids',
        })
        assertNoPayloads(db)
      })
      withDatabase(revocationPath, db => {
        assertColumns(db, {
          trust_revocation_organization: 'singleton organization_id',
          trust_revocation: 'revision revoked_key_id',
          trust_host_termination: 'device_id generation revision revoked_key_id',
        })
        assertNoPayloads(db)
      })
    },
  }
}
