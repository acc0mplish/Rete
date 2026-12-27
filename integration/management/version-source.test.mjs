import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['north'] }
const desktopBuild = {
  schemaVersion: 1, version: '1.0.0', os: 'linux', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
}
const device = (number, site = 'north') => ({
  id: `pc${String(number).padStart(2, '0')}`, name: `Desk ${number}`, site, generation: 1,
  fingerprint: number.toString(16).padStart(64, '0'),
})
const counts = (desktop = 0, other = 0, unreported = 0) => ({ desktop, other, unreported })
const expired = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t, devices, versionTargets) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-27T00:00:00Z') })
  const directory = mkdtempSync(join(tmpdir(), 'rete-version-source-'))
  const db = join(directory, 'fleet.sqlite')
  const config = {
    db, devices, members: [admin, viewer], versionTargets,
    sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    organization: { id: 'org', label: 'Organization' },
    plannedAssets: [{ id: 'planned', name: 'Desk planned', site: 'north' }],
  }
  const registry = createRegistry(config)
  const sql = new DatabaseSync(db)
  t.after(() => {
    sql.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    registry, sql,
    list: (query, member = admin) => registry.list(member, new URLSearchParams(query)),
    open: devices => createRegistry({ ...config, devices }),
  }
}

function report(registry, { id, generation, fingerprint }, fields = {}) {
  assert.deepEqual(registry.report(fingerprint, {
    id, generation, sequence: 1, os: 'linux', version: '1.0.0', ...fields,
  }), { accepted: true })
}

const sources = page => page.items.map(({ id, versionSource }) => [id, versionSource])
const ids = page => page.items.map(({ id }) => id)

test('ordinary SQLite list classifies current reports without targets or raw evidence', t => {
  const [desktop, plain, frontend, never, outside] = [1, 2, 3, 4, 5].map(n => device(n, n === 5 ? 'south' : 'north'))
  const { registry, list } = fixture(t, [desktop, plain, frontend, never, outside])
  report(registry, desktop, { desktopBuild })
  report(registry, plain)
  report(registry, frontend, { frontendBuild: { profile: 'full', terminal: true, clipboard: false } })
  report(registry, outside, { desktopBuild })

  const page = list({}, viewer)
  assert.deepEqual(page.versionSourceCounts, counts(1, 2, 1))
  assert.deepEqual(sources(page), [[desktop.id, 'desktop'], [plain.id, 'other'], [frontend.id, 'other'], [never.id, 'unreported']])
  assert.equal(page.items[3].lastReportAt, null)
  assert.ok(page.items.slice(0, 3).every(row => row.lastReportAt !== null))
  assert.equal(page.planned, 1)
  assert.equal(Object.hasOwn(page, 'versionSource'), false)
  assert.equal(Object.hasOwn(page, 'versionCounts'), false)
  for (const row of page.items) {
    for (const field of ['desktopBuild', 'frontendBuild', 'binding', 'sequence']) {
      assert.equal(Object.hasOwn(row, field), false)
    }
  }
  assert.deepEqual(list().versionSourceCounts, counts(2, 2, 1))
  assert.deepEqual(list({ site: 'south' }, viewer).versionSourceCounts, counts())
  for (const versionSource of ['desktop', 'other', 'unreported']) {
    const filtered = list({ versionSource }, viewer)
    assert.equal(filtered.versionSource, versionSource)
    assert.deepEqual(filtered.versionSourceCounts, page.versionSourceCounts)
    assert.equal(filtered.total, page.versionSourceCounts[versionSource])
    assert.equal(filtered.planned, 0)
    assert.deepEqual(filtered.items, page.items.filter(row => row.versionSource === versionSource))
  }

  for (const query of ['versionSource=', 'versionSource=Desktop', 'versionSource=desktop&versionSource=desktop']) {
    assert.throws(() => list(query, viewer), { status: 400, code: 'invalid-query' })
  }
})

test('report suspension and later omission preserve current-source semantics', t => {
  const first = device(1)
  const { registry, list } = fixture(t, [first, device(2)])
  report(registry, first, { desktopBuild })
  const { reportControl } = registry.detail(admin, first.id, true).device
  const suspended = registry.controlReport(admin, first.id, { action: 'suspend', revision: reportControl.revision })
  const query = { versionSource: 'desktop', reportMode: 'suspended' }
  const page = list(query, viewer)
  assert.deepEqual(sources(page), [[first.id, 'desktop']])
  assert.deepEqual(page.versionSourceCounts, counts(1, 0, 1))
  assert.deepEqual(page.reportModeCounts, { accepting: 0, suspended: 1 })
  assert.equal(list({ ...query, reportMode: 'accepting' }, viewer).total, 0)
  registry.controlReport(admin, first.id, { action: 'resume', revision: suspended.revision })
  report(registry, first, { sequence: 2 })
  assert.deepEqual(list().versionSourceCounts, counts(0, 1, 1))
  assert.equal(list({ versionSource: 'desktop' }).total, 0)
})

test('version source counts precede report-mode, feature, version and status filtering', t => {
  const [below, met, plain, unassigned, windows, outside] = [1, 2, 3, 4, 5, 6]
    .map(n => device(n, n === 6 ? 'south' : 'north'))
  const { registry, list } = fixture(t, [below, met, plain, unassigned, windows, outside], { linux: '2.0.0' })
  report(registry, below, {
    desktopBuild, policyObservation: { terminal: { version: 1, local: 'allow', effective: 'deny' } },
  })
  report(registry, met, { version: '2.0.0', desktopBuild: { ...desktopBuild, version: '2.0.0' } })
  report(registry, plain, { features: { profile: 'full', modules: { terminal: 'available' } } })
  report(registry, unassigned, { desktopBuild })
  report(registry, windows, { os: 'windows' })
  report(registry, outside, { desktopBuild })
  for (const groupDevices of [[below, met, plain, windows], [outside]]) {
    registry.assign(admin, {
      targets: groupDevices.map(({ id }) => ({
        id, editVersion: registry.detail(admin, id, true).device.editVersion,
      })),
      changes: { group: 'Support' },
    })
  }
  const group = registry.detail(admin, below.id, true).device.group.id
  const query = {
    site: 'north', q: 'desk', os: 'linux', group, versionSource: 'desktop', reportMode: 'accepting',
    feature: 'terminal', featureStatus: 'unknown', versionState: 'below', status: 'normal',
  }
  const page = list(query, viewer)
  assert.deepEqual(ids(page), [below.id])
  assert.deepEqual(page.versionSourceCounts, counts(2, 1))
  assert.deepEqual(page.reportModeCounts, { accepting: 2, suspended: 0 })
  assert.equal(page.featureCounts.unknown, 2)
  assert.deepEqual(page.versionCounts, { below: 1, met: 1, unknown: 0, unconfigured: 0 })
  assert.deepEqual(list({ ...query, q: 'Desk 1' }, viewer).versionSourceCounts, counts(1))
  assert.deepEqual(list({ versionSource: 'desktop', assignmentGap: 'group' }).versionSourceCounts, counts(1))
  const policy = list({ versionSource: 'desktop', policyReport: 'terminal:deny' })
  assert.deepEqual(policy.versionSourceCounts, counts(1))
  assert.deepEqual(ids(policy), [below.id])
})

test('current corruption fails closed within scope; stale evidence and replaced bindings are excluded', t => {
  const first = device(1)
  const outside = device(2, 'south')
  const { registry, list, open, sql } = fixture(t, [first, outside])
  report(registry, first, { desktopBuild })
  report(registry, outside, { desktopBuild })
  sql.prepare('UPDATE report_desktop_build SET desktop_build = ? WHERE binding IN (SELECT binding FROM assignment WHERE id = ?)')
    .run('{', outside.id)
  assert.deepEqual(list({}, viewer).versionSourceCounts, counts(1))
  assert.deepEqual(list({ q: 'Desk 1' }).versionSourceCounts, counts(1))
  assert.throws(() => list(), unavailable)
  assert.throws(() => list({ versionSource: 'other' }), unavailable)

  sql.prepare('UPDATE installation SET sequence = 2 WHERE id = ?').run(outside.id)
  assert.deepEqual(list().versionSourceCounts, counts(1, 1))
  const replacement = { ...first, generation: 2, fingerprint: 'f'.repeat(64) }
  const second = open([replacement, outside])
  t.after(() => second.close())
  const replacementPage = query => second.list(viewer, new URLSearchParams(query))
  assert.deepEqual(list({}, viewer).versionSourceCounts, counts())
  assert.deepEqual(sources(replacementPage({})), [[first.id, 'unreported']])
  report(second, replacement)
  assert.deepEqual(sources(replacementPage({})), [[first.id, 'other']])
})

test('20+1 cursor binds the source condition, all counts, and selected rows', t => {
  const selected = Array.from({ length: 21 }, (_, index) => device(index + 1))
  const hidden = device(22)
  const never = device(23)
  const { registry, list, sql } = fixture(t, [...selected, hidden, never])
  for (const member of selected) report(registry, member, { desktopBuild })
  report(registry, hidden)
  const query = { versionSource: 'desktop', limit: '20', sort: 'name' }
  const first = list(query)
  assert.equal(first.total, 21)
  assert.deepEqual(ids(first), selected.slice(0, 20).map(row => row.id))
  assert.deepEqual(first.versionSourceCounts, counts(21, 1, 1))
  assert.ok(first.nextCursor)
  const continuation = { ...query, cursor: first.nextCursor }
  const second = list(continuation)
  assert.deepEqual(ids(second), [selected[20].id])
  assert.deepEqual(second.versionSourceCounts, first.versionSourceCounts)
  assert.equal(second.nextCursor, null)
  assert.throws(() => list({ ...continuation, versionSource: 'other' }), expired)
  assert.throws(() => list({ limit: query.limit, sort: query.sort, cursor: first.nextCursor }), expired)

  report(registry, never)
  assert.throws(() => list(continuation), expired)

  const freshCursor = list(query).nextCursor
  sql.prepare(`UPDATE report_desktop_build SET binding = (SELECT binding FROM assignment WHERE id = ?)
    WHERE binding = (SELECT binding FROM assignment WHERE id = ?)`).run(hidden.id, selected[20].id)
  assert.deepEqual(list(query).versionSourceCounts, counts(21, 2))
  assert.throws(() => list({ ...query, cursor: freshCursor }), expired)
})
