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
const notFound = { status: 404, code: 'not-found' }
const common = { arch: 'x64', requiredMiB: 128 }
const checks = {
  windows: { ...common, space: 'insufficient', install: 'system', service: 'stopped', tray: 'unknown', session: 'active' },
  macos: { ...common, space: 'enough', screen: 'restart-required', input: 'granted' },
  linux: { ...common, space: 'unknown', session: 'wayland', capture: 'approval-required', input: 'unknown' },
}
const clearMac = { ...checks.macos, screen: 'granted' }

function fixture(t, deviceSites) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-group-preflight-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const db = join(directory, 'fleet.sqlite')
  const devices = deviceSites.map((site, index) => ({
    id: `pc${index + 1}`, name: 'Private device name', site, generation: 1,
    fingerprint: index.toString(16).padStart(64, '0'),
  }))
  function open(options = {}) {
    const registry = createRegistry({
      db, devices, members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
      sites: ['a', 'b', 'empty'].map(id => ({ id, label: id })), ...options,
    })
    t.after(() => registry.close())
    return registry
  }
  const registry = open()
  const read = (params = {}, source = registry) =>
    source.groupPreflight(admin, new URLSearchParams({ site: 'a', ...params }))
  const detail = id => registry.detail(admin, id).device
  function assign(id, group) {
    registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group } })
    return detail(id).group.id
  }
  function report(index, os, preflight = checks[os], sequence = 1) {
    const { id, generation, fingerprint } = devices[index]
    registry.report(fingerprint, { id, generation, sequence, os, version: '1.0.0', ...(preflight && { preflight }) })
  }
  function write(operation) {
    const writer = new DatabaseSync(db)
    try {
      operation(writer)
    } finally {
      writer.close()
    }
  }
  return { registry, devices, open, read, detail, assign, report, write }
}

function counts(overrides = {}) {
  return { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 0, clear: 0, ...overrides }
}

test('group preflight returns exact bulk rows and counts overlapping reasons before filtering', t => {
  const { registry, read, detail, assign, report, write } = fixture(t, ['a', 'a', 'a', 'a', 'a', 'b', 'a'])
  report(0, 'windows')
  report(1, 'macos')
  report(2, 'linux')
  report(3, 'macos', clearMac)
  report(5, 'macos')
  report(6, 'macos', clearMac)
  const ids = ['pc1', 'pc2', 'pc3', 'pc4', 'pc5']
  const group = assign(ids[0], 'Private group')
  for (const id of [...ids.slice(1), 'pc6']) assign(id, 'Private group')
  const sameSiteGroup = assign('pc7', 'Other group')

  const targets = ids.map(id => ({ id, editVersion: detail(id).editVersion }))
  const { items } = registry.previewPreflight(admin, { targets })
  const page = {
    scopeRevision: registry.me(admin).scopeRevision, asOf, siteId: 'a', groupId: group,
    reason: null, device: null, total: 5,
    counts: counts({ space: 1, windows: 1, macos: 1, linux: 1, unknown: 2, evidence: 1, clear: 1 }),
    items,
  }
  write(db => {
    const version = db.prepare('PRAGMA data_version')
    const before = version.get()
    assert.deepEqual(read({ group }), page)
    assert.deepEqual(version.get(), before)
  })
  for (const [reason, matches] of Object.entries({
    space: [0], windows: [0], macos: [1], linux: [2], unknown: [0, 2], evidence: [4], clear: [3],
  })) {
    assert.deepEqual(read({ group, reason }), { ...page, reason, items: matches.map(index => items[index]) })
  }
  assert.deepEqual(read({ group, reason: 'clear', device: 'pc1' }), {
    ...page, reason: 'clear', device: 'pc1', total: 1,
    counts: counts({ space: 1, windows: 1, unknown: 1 }), items: [],
  })
  for (const device of ['PC1', 'pc', 'pc6', 'pc7']) {
    assert.deepEqual(read({ group, device }), { ...page, device, total: 0, counts: counts(), items: [] })
  }
  const otherGroup = detail('pc6').group.id
  assert.throws(() => read({ group: otherGroup, device: 'absent', reason: 'clear' }), notFound)

  for (const [os, matching, expectedCounts] of [
    ['windows', [0], counts({ space: 1, windows: 1, unknown: 1 })],
    ['macos', [1, 3], counts({ macos: 1, clear: 1 })],
    ['linux', [2], counts({ linux: 1, unknown: 1 })],
    ['unknown', [4], counts({ evidence: 1 })],
  ]) {
    assert.deepEqual(read({ group, os }), {
      ...page, os, total: matching.length, counts: expectedCounts, items: matching.map(index => items[index]),
    })
  }
  assert.deepEqual(read({ group, os: 'macos', reason: 'clear' }), {
    ...page, os: 'macos', reason: 'clear', total: 2, counts: counts({ macos: 1, clear: 1 }), items: [items[3]],
  })
  assert.deepEqual(read({ group, os: 'macos', reason: 'clear', device: 'pc2' }), {
    ...page, os: 'macos', reason: 'clear', device: 'pc2', total: 1, counts: counts({ macos: 1 }), items: [],
  })
  for (const device of ['pc1', 'PC2', 'pc', 'pc6', 'pc7']) {
    assert.deepEqual(read({ group, os: 'macos', device }), {
      ...page, os: 'macos', device, total: 0, counts: counts(), items: [],
    })
  }
  assert.deepEqual(read({ group, os: 'unknown', reason: 'unknown' }), {
    ...page, os: 'unknown', reason: 'unknown', total: 1, counts: counts({ evidence: 1 }), items: [],
  })
  assert.deepEqual(read({ group: sameSiteGroup, os: 'windows' }), {
    ...page, groupId: sameSiteGroup, os: 'windows', total: 0, counts: counts(), items: [],
  })
  assert.throws(() => read({ group: otherGroup, os: 'macos' }), notFound)
  assert.throws(() => read({ group: otherGroup, os: '' }), notFound)
  assert.throws(() => read({ group: otherGroup, gap: '' }), notFound)
})

test('group preflight keeps the inclusive age boundary and suppresses superseded or unavailable evidence', t => {
  const { registry, open, read, detail, report, write } =
    fixture(t, ['a', 'a', 'a', 'a', 'a', 'a', 'a', 'b', 'a', 'b', 'b'])
  for (const index of [0, 1, 2, 3, 4, 6, 7, 8]) report(index, 'linux')
  report(2, 'linux', null, 2)
  write(db => {
    const received = db.prepare('UPDATE installation SET received_at = ? WHERE id = ?')
    received.run('2026-01-01T00:02:00.000Z', 'pc1')
    received.run('2026-01-01T00:01:59.999Z', 'pc2')
    received.run('2026-01-01T00:05:00.001Z', 'pc9')
    db.exec(`
      UPDATE report_preflight SET sequence = 2 WHERE binding = (SELECT binding FROM assignment WHERE id = 'pc4');
      UPDATE report_preflight SET binding = 'obsolete' WHERE binding = (SELECT binding FROM assignment WHERE id = 'pc7');
    `)
  })
  registry.controlReport(admin, 'pc5', { action: 'suspend', revision: detail('pc5').reportControl.revision })
  const page = read()
  assert.equal(Object.hasOwn(page, 'gap'), false)
  assert.deepEqual(page.items.map(({ status }) => status),
    ['unknown', 'stale', 'missing', 'missing', 'suspended', 'never', 'missing', 'stale'])
  assert.deepEqual(page.items.map(({ preflight }) => preflight),
    [{ ...checks.linux, receivedAt: '2026-01-01T00:02:00.000Z' }, ...Array(7).fill(null)])
  assert.deepEqual(page.counts, counts({ linux: 1, unknown: 1, evidence: 7 }))
  assert.deepEqual(read({ os: 'linux' }), {
    ...page, os: 'linux', total: 7, counts: counts({ linux: 1, unknown: 1, evidence: 6 }),
    items: page.items.filter(({ id }) => id !== 'pc6'),
  })
  assert.deepEqual(read({ os: 'unknown' }), {
    ...page, os: 'unknown', total: 1, counts: counts({ evidence: 1 }),
    items: [{ id: 'pc6', generation: 1, os: 'unknown', status: 'never', preflight: null }],
  })

  for (const [gap, ids] of Object.entries({
    suspended: ['pc5'], outage: [], never: ['pc6'], stale: ['pc2', 'pc9'], missing: ['pc3', 'pc4', 'pc7'],
  })) {
    assert.deepEqual(read({ gap }), {
      ...page, gap, total: ids.length, counts: counts({ evidence: ids.length }),
      items: page.items.filter(({ id }) => ids.includes(id)),
    })
  }

  registry.controlReport(admin, 'pc10', { action: 'suspend', revision: detail('pc10').reportControl.revision })
  const restarted = open({ collectionOutages: [{ site: 'b', lastConfirmedAt: null }] })
  const outage = [
    { id: 'pc11', generation: 1, os: 'unknown', status: 'outage', preflight: null },
    { id: 'pc8', generation: 1, os: 'linux', status: 'outage', preflight: null },
  ]
  const suspended = { id: 'pc10', generation: 1, os: 'unknown', status: 'suspended', preflight: null }
  for (const source of [registry, restarted]) {
    const sitePage = read({ site: 'b' }, source)
    assert.deepEqual(sitePage.items, [suspended, ...outage])
    assert.deepEqual(read({ site: 'b', gap: 'outage' }, source), {
      ...sitePage, gap: 'outage', total: 2, counts: counts({ evidence: 2 }), items: outage,
    })
    assert.deepEqual(read({ site: 'b', gap: 'suspended' }, source), {
      ...sitePage, gap: 'suspended', total: 1, counts: counts({ evidence: 1 }), items: [suspended],
    })
    assert.deepEqual(read({ site: 'b', os: 'linux' }, source), {
      ...sitePage, os: 'linux', total: 1, counts: counts({ evidence: 1 }), items: [outage[1]],
    })
    assert.deepEqual(read({ site: 'b', os: 'unknown' }, source), {
      ...sitePage, os: 'unknown', total: 2, counts: counts({ evidence: 2 }), items: [suspended, outage[0]],
    })
  }
  write(db => db.exec("UPDATE site_review_outage SET active = 0 WHERE site = 'b'"))
  assert.equal(read({ site: 'b', device: 'pc8' }).items[0].status, 'unknown')
  assert.deepEqual(read({ site: 'b', gap: 'outage' }).items, [])
  assert.deepEqual(read({ site: 'b', gap: 'outage' }, restarted).items, outage)
})

for (const [transition, change] of [
  ['site move', { site: 'b' }],
  ['replacement', { generation: 2, fingerprint: 'f'.repeat(64) }],
]) {
  test(`group preflight isolates prior evidence after a ${transition}`, t => {
    const { devices, open, read, assign, report } = fixture(t, ['a'])
    report(0, 'linux')
    const group = assign('pc1', 'Private group')
    assert.equal(read({ group }).items[0].status, 'unknown')
    const current = { ...devices[0], ...change }
    const reopened = open({ devices: [current] })
    const selected = read({ site: current.site, device: current.id }, reopened)
    assert.equal(selected.total, 1)
    assert.deepEqual(selected.counts, counts({ evidence: 1 }))
    assert.deepEqual(selected.items, [{
      id: current.id, generation: current.generation, os: 'unknown', status: 'never', preflight: null,
    }])
    if (current.site !== 'a') {
      assert.throws(() => read({ group }, reopened), notFound)
      assert.equal(read({ device: current.id }, reopened).total, 0)
    }
  })
}

test('group preflight sorts by ID, caps at 20 and filters before limiting', t => {
  const { devices, report, read } = fixture(t, Array(21).fill('a'))
  const ids = devices.map(({ id }) => id).sort()
  const last = ids.at(-1)
  report(devices.findIndex(({ id }) => id === last), 'macos', clearMac)
  const page = read()
  assert.equal(page.total, 21)
  assert.deepEqual(page.counts, counts({ evidence: 20, clear: 1 }))
  assert.deepEqual(page.items.map(({ id }) => id), ids.slice(0, 20))
  const filtered = read({ reason: 'clear' })
  assert.equal(filtered.total, 21)
  assert.deepEqual(filtered.counts, page.counts)
  assert.deepEqual(filtered.items.map(({ id }) => id), [last])
})

test('group preflight scopes counts and the 20-row limit to the selected OS', t => {
  const { devices, report, read } = fixture(t, Array(22).fill('a'))
  const ids = devices.map(({ id }) => id).sort()
  const last = ids.at(-1)
  for (const [index, { id }] of devices.entries()) {
    if (id !== ids[0]) report(index, 'macos', id === last ? clearMac : checks.macos)
  }
  assert.equal(read().items.some(({ id }) => id === last), false)
  const page = read({ os: 'macos' })
  assert.equal(page.os, 'macos')
  assert.equal(page.total, 21)
  assert.deepEqual(page.counts, counts({ macos: 20, clear: 1 }))
  assert.deepEqual(page.items.map(({ id }) => id), ids.slice(1, 21))
  assert.deepEqual(read({ os: 'macos', reason: 'clear' }), {
    ...page, reason: 'clear', items: [read({ device: last }).items[0]],
  })
})

test('group preflight intersects gap with group, OS and exact ID before tallying and limiting rows', t => {
  const { devices, assign, report, read } = fixture(t, [...Array(21).fill('a'), 'b'])
  const ids = devices.slice(0, 21).map(({ id }) => id).sort()
  const last = ids.at(-1)
  const group = assign(last, 'Target group')
  for (const id of [...ids.slice(0, 20), 'pc22']) assign(id, 'Target group')
  report(devices.findIndex(({ id }) => id === last), 'macos', null)
  report(21, 'macos', null)
  const page = read({ group })
  assert.deepEqual(page.items.map(({ id }) => id), ids.slice(0, 20))
  const selected = {
    ...page, gap: 'missing', total: 1, counts: counts({ evidence: 1 }),
    items: [{ id: last, generation: 1, os: 'macos', status: 'missing', preflight: null }],
  }
  assert.deepEqual(read({ group, gap: 'missing' }), selected)
  const query = { group, gap: 'missing', os: 'macos', device: last }
  assert.deepEqual(read({ ...query, reason: 'evidence' }), {
    ...selected, os: 'macos', device: last, reason: 'evidence',
  })
  assert.deepEqual(read({ ...query, reason: 'clear' }), {
    ...selected, os: 'macos', device: last, reason: 'clear', items: [],
  })
  for (const { os, device } of [
    { ...query, os: 'unknown' }, { ...query, device: last.toUpperCase() }, { ...query, device: 'pc22' },
  ]) {
    assert.deepEqual(read({ ...query, os, device }), {
      ...selected, os, device, total: 0, counts: counts(), items: [],
    })
  }
  assign(last, 'Other group')
  assert.deepEqual(read({ group, gap: 'missing' }), { ...selected, total: 0, counts: counts(), items: [] })
})

test('group preflight rechecks membership and rejects invalid queries', t => {
  const { registry, read } = fixture(t, [])
  const query = new URLSearchParams({ site: 'a', os: 'windows', gap: '' })
  assert.throws(() => registry.groupPreflight(null, query), { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry.groupPreflight({ ...viewer, role: 'admin' }, query),
    { status: 403, code: 'forbidden' })
  assert.throws(() => registry.groupPreflight({ ...admin, subject: 'changed' }, query),
    { status: 403, code: 'no-membership' })
  assert.throws(() => registry.groupPreflight(viewer, new URLSearchParams({ site: 'a', os: '' })),
    { status: 403, code: 'forbidden' })
  assert.throws(() => read({ site: 'missing', os: 'windows' }), notFound)
  assert.throws(() => read({ site: 'missing', os: '' }), notFound)
  assert.throws(() => read({ site: 'missing', gap: '' }), notFound)
  for (const malformed of [
    '', 'site=', 'site=a%0A', 'site=a&site=b', 'site=a&extra=x', 'site=a&group=',
    'site=a&group=bad', `site=a&group=${'A'.repeat(64)}`, `site=a&group=${'a'.repeat(64)}%0A`,
    'site=a&reason=', 'site=a&reason=Linux', 'site=a&reason=clear&reason=linux',
    'site=a&device=', 'site=a&device=pc%2F1', 'site=a&device=pc1&device=pc2',
    'site=a&os=', 'site=a&os=Windows', 'site=a&os=darwin', 'site=a&os=linux%0A',
    'site=a&os=windows,linux', 'site=a&os=linux&os=linux', 'site=a&os=windows&os=linux',
    'site=a&gap=', 'site=a&gap=Stale', 'site=a&gap=unknown', 'site=a&gap=stale%0A',
    'site=a&gap=stale,missing', 'site=a&gap=stale&gap=stale', 'site=a&gap=stale&gap=missing',
  ]) {
    assert.throws(() => registry.groupPreflight(admin, new URLSearchParams(malformed)),
      { status: 400, code: 'invalid-query' })
  }
})
