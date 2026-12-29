import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { assetReconciliation } from './registry/asset-reconciliation.mjs'

const organization = { id: 'fixture-org', label: 'Fixture' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'fixture', subject: 'admin', sites: ['north'] }
const sites = ['north', 'south'].map(id => ({ id, label: 'Same site name' }))
const asset = { id: 'fixture-asset', site: 'north', name: 'Repeated display name' }
const installed = { ...asset, generation: 1, fingerprint: 'a'.repeat(64) }
const reinstalled = { ...installed, generation: 2, fingerprint: 'b'.repeat(64) }
const replacement = { ...installed, id: 'replacement', fingerprint: 'c'.repeat(64) }

test('reconciliation follows persisted installation, replacement and retirement without writes', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-asset-reconciliation-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'fleet.sqlite')
  function open(devices, plannedAssets, inspect) {
    const registry = createRegistry({
      db: path, organization, sites, members: [admin], devices, plannedAssets,
    })
    try {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const tables = ['organization', 'installation', 'assignment', 'enrollment_event', 'used_certificate',
          'report_control', 'report_control_event', 'asset_lookup_audit']
        const snapshot = () => tables.map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
        const before = snapshot()
        const read = (status, overrides = {}) => assert.deepEqual(registry[assetReconciliation](admin, {
          organizationId: organization.id, siteId: asset.site, assetId: asset.id, controlCode: 'repeated',
          ...overrides,
        }), { status })
        inspect(read)
        assert.deepEqual(snapshot(), before)
      } finally {
        db.close()
      }
    } finally {
      registry.close()
    }
  }

  const original = { deviceId: asset.id, generation: 1 }
  const latest = { ...original, generation: 2 }
  const different = { assetId: replacement.id, deviceId: replacement.id, generation: 1 }
  open([], [asset], read => {
    read('planned')
    read('review', original)
  })
  open([installed], [], read => read('matched', original))
  open([reinstalled], [], read => {
    read('review', original)
    read('matched', latest)
  })
  open([replacement], [], read => {
    read('review', original)
    read('review', { ...latest, deviceId: replacement.id })
    read('retired', latest)
    read('matched', different)
  })
  open([replacement], [], read => {
    read('retired', latest)
    read('review', { ...latest, siteId: 'south' })
    read('review', { ...latest, organizationId: 'different-org' })
    read('matched', different)
  })
  open([{ ...replacement, site: 'south' }], [], read => {
    read('review', different)
    read('matched', { ...different, siteId: 'south' })
  })
})
