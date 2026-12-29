import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../registry.mjs'

export const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: [] }
export const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
export const start = Date.parse('2026-01-01T00:00:00.123Z')
export const iso = milliseconds => new Date(milliseconds).toISOString()

export function device(number, relayPool = 20, site = 'a') {
  return {
    id: `pc-${number}`, name: `PC ${number}`, generation: 1, site, relayPool,
    fingerprint: number.toString(16).padStart(64, '0'),
  }
}

export function fixture(t, devices = [device(1)]) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-relay-alerts-'))
  const filename = join(directory, 'registry.sqlite')
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function restart(currentDevices = devices) {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db: filename, devices: currentDevices, members: [admin, viewer],
      organization: { id: 'org', label: 'Fleet' },
      sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
    })
  }

  restart()
  db = new DatabaseSync(filename)
  const rows = sql => db.prepare(sql).all().map(row => ({ ...row }))
  const read = (member = admin, query = '') => registry.relayAlerts(member, new URLSearchParams(query))
  return {
    db, read, restart,
    get registry() { return registry },
    submit(target, sequence, optional = {}, fingerprint = target.fingerprint) {
      return registry.report(fingerprint, {
        id: target.id, generation: target.generation, sequence, os: 'linux', version: '1.0.0', ...optional,
      })
    },
    expect(items) {
      assert.deepEqual(read(), {
        scopeRevision: registry.me(admin).scopeRevision, asOf: iso(Date.now()), items,
      })
    },
    control(target, action) {
      const { revision } = registry.detail(admin, target.id).device.reportControl
      return registry.controlReport(admin, target.id, { action, revision })
    },
    samples: () => rows('SELECT binding, sequence, received_at, pool, status FROM relay_observation ORDER BY binding'),
    audits: () => rows('SELECT actor_hash, organization_id, recorded_at, returned_count FROM relay_alert_read_audit'),
    binding: target => db.prepare('SELECT binding FROM assignment WHERE id = ?').get(target.id).binding,
    reports: () => [
      rows('SELECT id, sequence, received_at FROM installation ORDER BY id'),
      rows('SELECT binding, sequence, received_at FROM report_history ORDER BY binding, sequence'),
    ],
  }
}

export const observation = (pool = 20, status = 'failed') => ({ relayObservation: { pool, status } })
export const item = (pool, affected, lastAt = start) => ({ pool, affected, lastAt: iso(lastAt) })
