import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRegistry } from './registry.mjs'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-desktop-history-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = join(dir, 'registry.sqlite')
  const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
  const device = { id: 'pc1', generation: 1, fingerprint: 'a'.repeat(64), name: 'PC' }
  const open = site => createRegistry({
    db, devices: [{ ...device, site }], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }], members: [admin],
  })
  let registry = open('a')
  t.after(() => registry?.close())
  return {
    db,
    move() {
      registry.close()
      registry = undefined
      registry = open('b')
    },
    detail: () => registry.detail(admin, device.id, false, false, true).device,
    submit: (sequence, desktopBuild) => registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.2.3',
      ...(desktopBuild && { desktopBuild }),
    }),
  }
}

test('same-generation site move clears desktop history and retains the replay floor', t => {
  const f = fixture(t)
  const build = {
    schemaVersion: 1, version: '1.2.3', os: 'linux', profile: 'agent',
    terminalExcluded: false, microphoneExcluded: true,
  }
  f.submit(1, build)
  assert.deepEqual(f.detail().desktopHistory, [{ sequence: 1, build }])
  f.move()
  const moved = f.detail()
  assert.equal(moved.lastReportAt, null)
  assert.equal(moved.desktopBuild, undefined)
  assert.deepEqual(moved.recentReports, [])
  assert.deepEqual(moved.desktopHistory, [])
  assert.throws(() => f.submit(1, build), { status: 409, code: 'invalid-sequence' })
  const next = { ...build, microphoneExcluded: false }
  assert.deepEqual(f.submit(2, next), { accepted: true })
  assert.deepEqual(f.detail().desktopHistory, [{ sequence: 2, build: next }])
})

test('desktop history rejects corrupt, stale and missing reports even without a current build', t => {
  const f = fixture(t)
  f.submit(1)
  f.submit(2)
  const db = new DatabaseSync(f.db)
  t.after(() => db.close())
  const unavailable = { status: 503, code: 'unavailable' }
  db.exec("UPDATE report_history SET received_at = '2000-01-01T00:00:00.000Z' WHERE sequence = 2")
  assert.throws(f.detail, unavailable)
  db.exec('UPDATE report_history SET received_at = (SELECT received_at FROM installation) WHERE sequence = 2')
  assert.equal(f.detail().desktopHistory.length, 2)
  db.exec("UPDATE report_history SET desktop_build = '{' WHERE sequence = 2")
  assert.throws(f.detail, unavailable)
  db.exec('DELETE FROM report_history WHERE sequence = 2')
  assert.throws(f.detail, unavailable)
  db.exec('DELETE FROM report_history')
  assert.throws(f.detail, unavailable)
})
