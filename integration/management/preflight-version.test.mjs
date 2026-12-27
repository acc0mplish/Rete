import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const firstReceipt = '2026-12-27T00:00:00.000Z'
const preflight = {
  arch: 'x64', requiredMiB: 128, space: 'enough', session: 'wayland',
  capture: 'approval-required', input: 'unknown',
}
const desktopBuild = {
  schemaVersion: 1, version: '2.0.0-rc.2', os: 'linux', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}
const unreported = { source: 'unreported', version: null, target: null, state: 'unknown', receivedAt: null }

function fixture(t, count, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(firstReceipt) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-preflight-version-'))
  const db = join(directory, 'fleet.sqlite')
  const devices = Array.from({ length: count }, (_, index) => ({
    id: `pc${index + 1}`, name: 'Office', site: index % 2 ? 'b' : 'a', generation: 1,
    fingerprint: index.toString(16).padStart(64, '0'),
  }))
  const registry = createRegistry({
    db, devices, members: [admin], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
    versionTargets: { linux: '2.0.0-rc.10+target' }, ...options,
  })
  t.after(() => {
    registry.close()
    rmSync(directory, { force: true, recursive: true })
  })
  const detail = id => registry.detail(admin, id).device
  const body = ids => ({ targets: ids.map(id => ({ id, editVersion: detail(id).editVersion })) })
  function report(index, fields = {}) {
    const { fingerprint, id, generation } = devices[index]
    assert.deepEqual(registry.report(fingerprint, {
      id, generation, sequence: 1, os: 'linux', version: desktopBuild.version, preflight, ...fields,
    }), { accepted: true })
  }
  return { registry, body, report, detail, db }
}

test('bulk version evidence reflects the latest accepted report and SemVer precedence', t => {
  const { registry, body, report } = fixture(t, 3)
  report(0, { desktopBuild })
  report(1, {
    os: 'macos', version: '1.3.0',
    preflight: { arch: 'x64', requiredMiB: 128, space: 'enough', screen: 'denied', input: 'granted' },
  })
  const selection = body(['pc3', 'pc2', 'pc1'])
  const target = '2.0.0-rc.10+target'
  const legacy = registry.previewPreflight(admin, selection)
  const below = { source: 'desktop', version: desktopBuild.version, target, state: 'below', receivedAt: firstReceipt }
  const other = { source: 'other', version: '1.3.0', target: null, state: 'unconfigured', receivedAt: firstReceipt }
  const expected = [unreported, other, below]
  assert.deepEqual(registry.previewPreflight(admin, selection, true), {
    ...legacy,
    items: legacy.items.map((row, index) => ({ ...row, versionEvidence: expected[index] })),
  })

  t.mock.timers.tick(1)
  const version = '2.0.0-rc.10+reported'
  report(0, { sequence: 2, version })
  const { items } = registry.previewPreflight(admin, selection, true)
  assert.deepEqual(items[2].versionEvidence, {
    source: 'other', version, target, state: 'met', receivedAt: new Date().toISOString(),
  })
  assert.equal(items[2].preflight.receivedAt, items[2].versionEvidence.receivedAt)
})

test('bulk version evidence survives suspension, outage and stale or future checks', t => {
  const { registry, body, report, detail } = fixture(t, 5, {
    collectionOutages: [{ site: 'b', lastConfirmedAt: null }],
  })
  for (const index of [0, 1, 2, 4]) report(index, { desktopBuild })
  registry.controlReport(admin, 'pc1', { action: 'suspend', revision: detail('pc1').reportControl.revision })
  const selection = body(['pc1', 'pc2', 'pc3', 'pc4', 'pc5'])
  t.mock.timers.tick(180_000)
  assert.equal(registry.previewPreflight(admin, selection, true).items[2].status, 'enough')
  t.mock.timers.tick(1)
  const { items } = registry.previewPreflight(admin, selection, true)
  assert.deepEqual(items.map(({ status, preflight }) => [status, preflight]), [
    ['suspended', null], ['outage', null], ['stale', null], ['outage', null], ['stale', null],
  ])
  const saved = {
    source: 'desktop', version: desktopBuild.version, target: '2.0.0-rc.10+target',
    state: 'below', receivedAt: firstReceipt,
  }
  assert.deepEqual(items.map(row => row.versionEvidence), [saved, saved, saved, unreported, saved])

  t.mock.timers.setTime(Date.parse(firstReceipt) - 1)
  const [future] = registry.previewPreflight(admin, { targets: [selection.targets[4]] }, true).items
  assert.deepEqual(future, { ...items[4], status: 'stale', preflight: null, versionEvidence: saved })
})

test('bulk version evidence rejects selected corrupt builds after validating all targets', t => {
  const { registry, body, report, db } = fixture(t, 2)
  report(0, { desktopBuild })
  report(1)
  const selected = body(['pc2', 'pc1'])
  const writer = new DatabaseSync(db)
  try {
    writer.exec("UPDATE report_desktop_build SET desktop_build = '{'")
  } finally {
    writer.close()
  }
  assert.deepEqual(registry.previewPreflight(admin, selected).items.map(row => row.id), ['pc2', 'pc1'])
  assert.equal(registry.previewPreflight(admin, { targets: selected.targets.slice(0, 1) }, true)
    .items[0].versionEvidence.source, 'other')
  assert.throws(() => registry.previewPreflight(admin, selected, true), { status: 503, code: 'unavailable' })
  assert.throws(() => registry.previewPreflight(admin, {
    targets: [selected.targets[1], { ...selected.targets[0], id: 'absent' }],
  }, true), { status: 404, code: 'not-found' })
  assert.throws(() => registry.previewPreflight(admin, {
    targets: [selected.targets[1], { ...selected.targets[0], editVersion: 'f'.repeat(64) }],
  }, true), { status: 409, code: 'stale-preflight-preview' })
})

test('bulk version evidence reads desktop builds once for the exact selected IDs', t => {
  const prepare = DatabaseSync.prototype.prepare
  const reads = []
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const statement = prepare.call(this, sql)
    if (/JOIN report_desktop_build AS b\b/.test(sql)) {
      for (const method of ['all', 'get']) {
        const read = statement[method]
        t.mock.method(statement, method, (...args) => {
          reads.push({ method, args, inTransaction: this.isTransaction })
          return read.apply(statement, args)
        })
      }
    }
    return statement
  })
  const { registry, body, report } = fixture(t, 101)
  const ids = Array.from({ length: 100 }, (_, index) => `pc${101 - index}`)
  report(100, { desktopBuild })
  const selected = body(ids)
  reads.length = 0
  registry.previewPreflight(admin, selected)
  assert.deepEqual(reads, [])
  const { items } = registry.previewPreflight(admin, selected, true)
  assert.deepEqual(items.map(row => row.id), ids)
  assert.deepEqual(items.map(row => row.versionEvidence.source), ['desktop', ...Array(99).fill('unreported')])
  assert.equal(reads.length, 1)
  const [{ method, args, inTransaction }] = reads
  assert.equal(method, 'all')
  assert.equal(inTransaction, true)
  assert.equal(args.length, 1)
  assert.deepEqual(JSON.parse(args[0]).sort(), [...ids].sort())
})
