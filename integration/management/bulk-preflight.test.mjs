import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const asOf = '2026-01-01T00:05:00.000Z'
const common = { arch: 'x64', requiredMiB: 128 }
const checks = {
  windows: { ...common, space: 'insufficient', install: 'system', service: 'running', tray: 'running', session: 'active' },
  macos: { ...common, space: 'enough', screen: 'denied', input: 'granted' },
  linux: { ...common, space: 'unknown', session: 'wayland', capture: 'approval-required', input: 'unknown' },
}

function fixture(t, count, overrides = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-bulk-preflight-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const db = join(directory, 'fleet.sqlite')
  const devices = Array.from({ length: count }, (_, index) => ({
    id: `pc${index + 1}`, name: 'Office', site: index % 2 ? 'b' : 'a',
    generation: index + 1, fingerprint: index.toString(16).padStart(64, '0'),
  }))
  function open(options = {}) {
    const registry = createRegistry({
      db, devices, members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
      ...overrides, ...options,
    })
    t.after(() => registry.close())
    return registry
  }
  const registry = open()
  const detail = (id, source = registry) => source.detail(admin, id).device
  const body = (ids, source = registry) => ({
    targets: ids.map(id => ({ id, editVersion: detail(id, source).editVersion })),
  })
  function report(index, os, sequence = 1, preflight = checks[os]) {
    const { id, generation, fingerprint } = devices[index]
    registry.report(fingerprint, {
      id, generation, sequence, os, version: '1.0.0', ...(preflight && { preflight }),
    })
  }
  function write(operation) {
    const writer = new DatabaseSync(db)
    try {
      operation(writer)
    } finally {
      writer.close()
    }
  }
  return { registry, devices, detail, body, report, write, open }
}

test('admin preview returns exact detail checks for all platforms in request order across sites', t => {
  const { registry, detail, body, report } = fixture(t, 4)
  assert.equal(registry.me(admin).bulkPreflightSupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'bulkPreflightSupported'), false)
  report(0, 'windows')
  report(1, 'macos')
  report(2, 'linux')
  const request = body(['pc3', 'pc2', 'pc4', 'pc1'])
  assert.deepEqual(registry.previewPreflight(admin, request), {
    scopeRevision: registry.me(admin).scopeRevision,
    asOf,
    items: [
      { id: 'pc3', generation: 3, os: 'linux', status: 'unknown', preflight: detail('pc3').preflight },
      { id: 'pc2', generation: 2, os: 'macos', status: 'enough', preflight: detail('pc2').preflight },
      { id: 'pc4', generation: 4, os: 'unknown', status: 'never', preflight: null },
      { id: 'pc1', generation: 1, os: 'windows', status: 'insufficient', preflight: detail('pc1').preflight },
    ],
  })
  report(2, 'linux', 2, null)
  assert.deepEqual(registry.previewPreflight(admin, request).items[0], {
    id: 'pc3', generation: 3, os: 'linux', status: 'missing', preflight: null,
  })
})

test('suspension and outage take precedence even when no report exists', t => {
  const { registry, body, report, detail } = fixture(t, 3, {
    collectionOutages: [{ site: 'a', lastConfirmedAt: null }],
  })
  report(0, 'windows')
  registry.controlReport(admin, 'pc1', { action: 'suspend', revision: detail('pc1').reportControl.revision })
  registry.controlReport(admin, 'pc2', { action: 'suspend', revision: detail('pc2').reportControl.revision })
  assert.deepEqual(registry.previewPreflight(admin, body(['pc1', 'pc2', 'pc3'])).items, [
    { id: 'pc1', generation: 1, os: 'windows', status: 'suspended', preflight: null },
    { id: 'pc2', generation: 2, os: 'unknown', status: 'suspended', preflight: null },
    { id: 'pc3', generation: 3, os: 'unknown', status: 'outage', preflight: null },
  ])
})

test('bulk checks require both startup and current site declarations to allow reporting', t => {
  const { registry, body, report, open, write } = fixture(t, 2)
  report(0, 'windows')
  report(1, 'macos')
  const ids = ['pc1', 'pc2']
  const request = body(ids)
  const preview = (source, input = request) => source.previewPreflight(admin, input).items
  const [first, second] = preview(registry)
  assert.deepEqual(first.preflight, { ...checks.windows, receivedAt: asOf })
  const outage = { ...first, status: 'outage', preflight: null }
  const concurrent = open({ collectionOutages: [{ site: 'a', lastConfirmedAt: null }] })
  assert.deepEqual(preview(registry), [outage, second])

  write(db => db.exec("UPDATE site_review_outage SET active = 0 WHERE site = 'a'"))
  assert.deepEqual(preview(concurrent, body(ids, concurrent)), [outage, second])
  assert.deepEqual(preview(registry), [first, second])
  write(db => db.exec("DELETE FROM site_review_outage WHERE site = 'a'"))
  assert.deepEqual(preview(registry), [outage, second])
})

test('only latest binding and sequence within the inclusive age window provide checks', t => {
  const { registry, body, report, write } = fixture(t, 7)
  const ages = [0, 180_000, 180_001, 900_001, -1, 1, 1]
  ages.forEach((age, index) => report(index, 'linux'))
  write(db => {
    const setReceived = db.prepare('UPDATE installation SET received_at = ? WHERE id = ?')
    ages.forEach((age, index) =>
      setReceived.run(new Date(Date.parse(asOf) - age).toISOString(), `pc${index + 1}`))
    db.exec(`
      UPDATE report_preflight SET sequence = 2 WHERE binding = (SELECT binding FROM assignment WHERE id = 'pc6');
      UPDATE report_preflight SET binding = 'obsolete' WHERE binding = (SELECT binding FROM assignment WHERE id = 'pc7');
    `)
  })
  const { items } = registry.previewPreflight(admin, body(ages.map((_, index) => `pc${index + 1}`)))
  assert.deepEqual(items.map(item => item.status), ['unknown', 'unknown', 'stale', 'stale', 'stale', 'missing', 'missing'])
  assert.deepEqual(items.map(item => item.preflight?.receivedAt ?? null),
    [asOf, '2026-01-01T00:02:00.000Z', null, null, null, null, null])
})

test('validates entire request, authorization and versions and accepts at most 120 targets', t => {
  const { registry, devices, body, report } = fixture(t, 121, { versionTargets: { linux: '2.0.0' } })
  devices.forEach((_, index) => {
    if (index % 2) report(index, 'linux')
  })
  const ids = devices.map(device => device.id).reverse()
  const selected = ids.slice(0, 120)
  const request = body(selected)
  const legacy = registry.previewPreflight(admin, request)
  assert.deepEqual(legacy.items.map(item => item.id), selected)
  const reported = { source: 'other', version: '1.0.0', target: '2.0.0', state: 'below', receivedAt: asOf }
  const unreported = { source: 'unreported', version: null, target: null, state: 'unknown', receivedAt: null }
  assert.deepEqual(registry.previewPreflight(admin, request, true), {
    ...legacy,
    items: legacy.items.map((item, index) => ({ ...item, versionEvidence: index % 2 ? reported : unreported })),
  })
  const [first] = request.targets
  const invalid = { status: 400, code: 'invalid-preflight-preview' }
  const oversized = body(ids)
  assert.throws(() => registry.previewPreflight(admin, oversized, true), invalid)
  for (const malformed of [
    null, oversized, { targets: [] }, { targets: [first, first] }, { targets: [first, null] },
    { targets: [{ ...first, editVersion: 'short' }] },
    { targets: [{ ...first, editVersion: first.editVersion + '\n' }] },
    { targets: [{ ...first, generation: 1 }] }, { ...request, scopeRevision: 'extra' },
  ]) assert.throws(() => registry.previewPreflight(admin, malformed), invalid)
  for (const includeVersionEvidence of [undefined, true]) {
    assert.throws(() => registry.previewPreflight(viewer, request, includeVersionEvidence),
      { status: 403, code: 'forbidden' })
    assert.throws(() => registry.previewPreflight({ ...viewer, role: 'admin' }, request, includeVersionEvidence),
      { status: 403, code: 'forbidden' })
    assert.throws(() => registry.previewPreflight(null, request, includeVersionEvidence),
      { status: 401, code: 'unauthenticated' })
  }
  registry.assign(admin, { targets: [request.targets.at(-1)], changes: { group: 'Office' } })
  for (const includeVersionEvidence of [undefined, true]) {
    assert.throws(() => registry.previewPreflight(admin, request, includeVersionEvidence),
      { status: 409, code: 'stale-preflight-preview' })
  }
  assert.throws(() => registry.previewPreflight(admin, {
    targets: [...request.targets.slice(1), { ...first, id: 'absent' }],
  }), { status: 404, code: 'not-found' })
})

for (const [transition, update] of [
  ['replacement', device => ({ ...device, generation: 5, fingerprint: 'f'.repeat(64) })],
  ['site move', device => ({ ...device, site: 'b' })],
]) {
  test(`${transition} rejects the old binding and isolates the new one from old checks`, t => {
    const { registry, devices, body, report, open } = fixture(t, 2)
    report(0, 'linux')
    const selected = body(['pc2', 'pc1'])
    const reopened = open({ devices: [update(devices[0]), devices[1]] })
    for (const includeVersionEvidence of [undefined, true]) {
      assert.throws(() => registry.previewPreflight(admin, selected, includeVersionEvidence),
        { status: 404, code: 'not-found' })
      assert.throws(() => reopened.previewPreflight(admin, selected, includeVersionEvidence),
        { status: 409, code: 'stale-preflight-preview' })
    }
    const request = body(['pc1'], reopened)
    const { items } = reopened.previewPreflight(admin, request)
    assert.equal(items[0].preflight, null)
    assert.equal(items[0].generation, update(devices[0]).generation)
    assert.deepEqual(reopened.previewPreflight(admin, request, true).items, [{
      ...items[0],
      versionEvidence: { source: 'unreported', version: null, target: null, state: 'unknown', receivedAt: null },
    }])
  })
}
