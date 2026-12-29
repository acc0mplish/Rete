import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../registry.mjs'

export const time = Date.parse('2026-01-01T00:00:00.000Z')
export const iso = (ms = time) => new Date(ms).toISOString()
export const admin = { id: 'admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: ['s1'] }
export const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer' }
export const rollout = { organizationId: 'org', revision: 2, previousKeyId: 'a'.repeat(32), targetKeyId: 'b'.repeat(32) }
export const unavailable = { status: 503, code: 'unavailable' }
export const forbidden = { status: 403, code: 'forbidden' }
export const invalidQuery = { status: 400, code: 'invalid-query' }

export function device(id, number, site = 's1', generation = 1) {
  return { id, name: id, site, generation, fingerprint: number.toString(16).padStart(64, '0') }
}

export const pc = device('pc', 1)

export function fixture(t, devices = [pc]) {
  t.mock.timers.enable({ apis: ['Date'], now: time })
  const directory = mkdtempSync(join(tmpdir(), 'rete-trust-rollout-'))
  const dbPath = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(dbPath)
  const handles = []
  t.after(() => {
    handles.forEach(handle => handle.close())
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    db,
    open(overrides = {}) {
      const registry = createRegistry({
        db: dbPath, devices, members: [admin, viewer],
        organization: { id: 'org', label: 'Fleet' },
        sites: ['s1', 's2'].map(id => ({ id, label: id })),
        trustRollout: rollout, ...overrides,
      })
      handles.push(registry)
      return registry
    },
    rows: table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    clock: ms => t.mock.timers.setTime(ms),
  }
}

export function observation(keyId = rollout.targetKeyId, overrides = {}) {
  return { organizationId: rollout.organizationId, revision: rollout.revision, keyId, ...overrides }
}

export function report(registry, installed, sequence, trustObservation, extra = {}) {
  return registry.report(installed.fingerprint, {
    id: installed.id, generation: installed.generation, sequence, os: 'linux', version: '1.0.0',
    ...(trustObservation === undefined ? {} : { trustObservation }), ...extra,
  })
}

export const read = (registry, query = '', member = admin) =>
  registry.trustRollout(member, new URLSearchParams(query))

export function row({ id, site, generation }, status, receivedAt = null) {
  return { id, site, generation, status, receivedAt }
}

export function page(registry, all, { offset = 0, revision = rollout.revision, asOf = iso() } = {}) {
  const counts = { target: 0, previous: 0, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 }
  for (const { status } of all) counts[status]++
  assert.deepEqual(read(registry, offset ? `offset=${offset}` : ''), {
    scopeRevision: registry.me(admin).scopeRevision, asOf, revision,
    counts, total: all.length, offset, items: all.slice(offset, offset + 20),
  })
}
