import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const start = Date.parse('2026-01-01T00:00:00.123Z')
const interval = 180_000
const gap = interval + 1
const pc = { id: 'pc1', name: 'Office PC', site: 'a', generation: 1, fingerprint: 'a'.repeat(64) }
const admin = { id: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const outside = { ...viewer, id: 'outside', subject: 'outside', sites: ['b'] }
const forbidden = { status: 403, code: 'forbidden' }
const stale = { status: 409, code: 'invalid-sequence' }
const missing = { status: 404, code: 'not-found' }
const unavailable = { status: 503, code: 'unavailable' }

const iso = offset => new Date(start + offset).toISOString()
const detail = (registry, member = admin) => registry.detail(member, pc.id).device

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-recovery-'))
  const db = join(directory, 'registry.sqlite')
  const registries = new Set()
  t.after(() => {
    for (const registry of registries) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    at(offset) {
      t.mock.timers.setTime(start + offset)
    },
    open({ devices = [pc], collectionOutages } = {}) {
      const registry = createRegistry({
        db, devices, collectionOutages, members: [admin, viewer, outside],
        organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
      })
      registries.add(registry)
      return registry
    },
    close(registry) {
      registry.close()
      registries.delete(registry)
    },
    sql(statement) {
      const connection = new DatabaseSync(db)
      try {
        connection.exec(statement)
      } finally {
        connection.close()
      }
    },
  }
}

function submit(registry, sequence, device = pc, evidence = {}) {
  return registry.report(device.fingerprint, {
    id: device.id, generation: device.generation, sequence,
    os: sequence % 2 ? 'linux' : 'windows', version: `1.0.${sequence}`, ...evidence,
  })
}

function accept(registry, sequence, device, evidence) {
  assert.deepEqual(submit(registry, sequence, device, evidence), { accepted: true })
}

function observation(registry) {
  const { lastReportAt, os, version, reportState, recentReports, reportRecovery, frontendBuild } = detail(registry)
  return { lastReportAt, os, version, reportState, recentReports, reportRecovery, frontendBuild }
}

function absent(device) {
  assert.equal(Object.hasOwn(device, 'reportRecovery'), false)
}

function recovery(registry, previous, first, confirmed = null) {
  const device = detail(registry)
  assert.equal(device.reportState, 'normal')
  assert.deepEqual(device.reportRecovery, {
    phase: confirmed === null ? 'observing' : 'confirmed',
    previousAt: iso(previous),
    firstAt: iso(first),
    confirmedAt: confirmed === null ? null : iso(confirmed),
  })
}

function establish(f, registry) {
  accept(registry, 1)
  f.at(gap)
  accept(registry, 2)
  recovery(registry, 0, gap)
}

test('strict gap boundary, inclusive confirmation boundary, and stable evidence past history retention', t => {
  const f = fixture(t)
  const registry = f.open()
  accept(registry, 1)
  f.at(interval)
  accept(registry, 2)
  absent(detail(registry))

  const first = interval + gap
  f.at(first)
  accept(registry, 5)
  recovery(registry, interval, first)
  assert.equal(detail(registry).lastReportAt, iso(first))

  const confirmed = first + interval
  f.at(confirmed)
  accept(registry, 9)
  recovery(registry, interval, first, confirmed)
  for (let sequence = 10; sequence <= 31; sequence++) {
    f.at(confirmed + sequence)
    accept(registry, sequence)
  }
  const retained = detail(registry).recentReports
  assert.equal(retained.length, 20)
  assert.ok(retained.every(entry => entry.sequence > 9))
  recovery(registry, interval, first, confirmed)
  f.at(confirmed + 31 + gap)
  assert.equal(detail(registry).reportState, 'delayed')
  absent(detail(registry))
  accept(registry, 32)
  recovery(registry, confirmed + 31, confirmed + 31 + gap)
})

test('a second late report replaces observing evidence and equal timestamps can confirm', t => {
  const f = fixture(t)
  const registry = f.open()
  establish(f, registry)
  f.at(2 * gap)
  accept(registry, 3)
  recovery(registry, gap, 2 * gap)
  accept(registry, 4)
  recovery(registry, gap, 2 * gap, 2 * gap)
})

test('future observations are hidden and a backwards acceptance resets recovery', t => {
  const f = fixture(t)
  const registry = f.open()
  establish(f, registry)
  accept(registry, 3)
  recovery(registry, 0, gap, gap)
  f.at(gap - 1)
  assert.equal(detail(registry).lastReportAt, iso(gap))
  absent(detail(registry))
  f.at(gap)
  recovery(registry, 0, gap, gap)
  f.at(gap - 1)
  accept(registry, 4)
  absent(detail(registry))
  f.at(2 * gap - 1)
  accept(registry, 5)
  recovery(registry, gap - 1, 2 * gap - 1)
})

test('access and rejected reports leave recovery and existing report data unchanged', t => {
  const f = fixture(t)
  const registry = f.open()
  establish(f, registry)
  const before = observation(registry)
  absent(detail(registry, viewer))
  absent(detail(registry, { ...viewer, role: 'admin' }))
  assert.throws(() => detail(registry, outside), missing)
  assert.throws(() => detail(registry, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => detail(registry, { ...admin, subject: 'other' }), { status: 403, code: 'no-membership' })
  for (const member of [admin, viewer]) {
    const { items } = registry.list(member, new URLSearchParams())
    assert.equal(items.length, 1)
    absent(items[0])
  }

  f.at(gap + 1)
  assert.throws(() => submit(registry, 2), stale)
  assert.throws(() => submit(registry, 1), stale)
  assert.throws(() => submit(registry, 3, { ...pc, fingerprint: 'b'.repeat(64) }), forbidden)
  assert.throws(() => submit(registry, 3, { ...pc, generation: 2 }), forbidden)
  assert.throws(() => submit(registry, 3, pc, { receivedAt: iso(0) }),
    { status: 400, code: 'invalid-report' })
  assert.deepEqual(observation(registry), before)
  accept(registry, 7)
  recovery(registry, 0, gap, gap + 1)
})

test('restart preserves observing and confirmed evidence for the same binding', t => {
  const f = fixture(t)
  let registry = f.open()
  establish(f, registry)
  f.close(registry)
  registry = f.open()
  recovery(registry, 0, gap)
  f.at(gap + 1)
  accept(registry, 3)
  f.close(registry)
  registry = f.open()
  recovery(registry, 0, gap, gap + 1)
})

test('existing report history does not become a deployment baseline', t => {
  const f = fixture(t)
  let registry = f.open()
  establish(f, registry)
  f.close(registry)
  f.sql('DROP TABLE report_recovery')
  registry = f.open()
  assert.equal(detail(registry).recentReports.length, 2)
  absent(detail(registry))
  f.at(2 * gap)
  accept(registry, 3)
  absent(detail(registry))
  f.at(3 * gap)
  accept(registry, 4)
  recovery(registry, 2 * gap, 3 * gap)
})

for (const { transition, next, sequence, retire } of [
  { transition: 'movement', next: { ...pc, site: 'b' }, sequence: 3 },
  { transition: 'replacement', next: { ...pc, generation: 2, fingerprint: 'b'.repeat(64) }, sequence: 1 },
  { transition: 'retirement and re-enrollment', next: { ...pc, generation: 2, fingerprint: 'c'.repeat(64) },
    sequence: 1, retire: true },
]) {
  test(`${transition} starts a new recovery baseline`, t => {
    const f = fixture(t)
    const original = f.open()
    establish(f, original)
    if (retire) {
      const retired = f.open({ devices: [] })
      assert.throws(() => detail(retired), missing)
      assert.throws(() => detail(original), missing)
      assert.throws(() => submit(original, 3), forbidden)
      f.close(retired)
    }
    const current = f.open({ devices: [next] })
    absent(detail(current))
    assert.throws(() => detail(original), missing)
    assert.throws(() => submit(original, 3), forbidden)
    f.at(2 * gap)
    accept(current, sequence, next)
    absent(detail(current))
    f.at(3 * gap)
    accept(current, sequence + 1, next)
    recovery(current, 2 * gap, 3 * gap)
  })
}

test('suspension and resumption invalidate evidence across open connections', t => {
  const f = fixture(t)
  const reporter = f.open()
  const controller = f.open()
  establish(f, reporter)
  const change = action => controller.controlReport(admin, pc.id, {
    action, revision: detail(controller).reportControl.revision,
  })
  assert.equal(change('suspend').suspended, true)
  absent(detail(reporter))
  assert.throws(() => submit(reporter, 3), forbidden)
  assert.equal(change('resume').suspended, false)
  absent(detail(reporter))
  f.at(2 * gap)
  accept(reporter, 3)
  absent(detail(controller))
  f.at(3 * gap)
  accept(controller, 4)
  recovery(reporter, 2 * gap, 3 * gap)
})

test('shared outage changes gate live readers and writers across start and clearance', t => {
  const f = fixture(t)
  const original = f.open()
  const peer = f.open()
  accept(original, 1)
  f.at(gap)
  accept(peer, 2)
  recovery(original, 0, gap)

  const during = f.open({ collectionOutages: [{ site: 'a', lastConfirmedAt: iso(gap) }] })
  assert.equal(detail(original).reportState, 'normal')
  absent(detail(original))
  absent(detail(during))
  accept(original, 3)
  absent(detail(peer))
  f.at(2 * gap)
  accept(during, 4)
  absent(detail(original))
  absent(detail(during))

  const cleared = f.open()
  absent(detail(original))
  absent(detail(cleared))
  f.at(3 * gap)
  accept(during, 5)
  absent(detail(cleared))
  f.at(4 * gap)
  accept(original, 6)
  absent(detail(cleared))
  f.at(5 * gap)
  accept(cleared, 7)
  recovery(original, 4 * gap, 5 * gap)
  absent(detail(during))
  accept(peer, 8)
  recovery(cleared, 4 * gap, 5 * gap, 5 * gap)
  absent(detail(during))
})

test('report recovery write failure rolls back the whole accepted-report transaction', t => {
  const f = fixture(t)
  const registry = f.open()
  establish(f, registry)
  const before = observation(registry)
  const frontendBuild = { profile: 'full', terminal: true, clipboard: true }

  for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    f.sql(`
      CREATE TRIGGER deny_recovery_${operation} BEFORE ${operation} ON report_recovery
      BEGIN SELECT RAISE(ABORT, 'injected report recovery failure'); END;
    `)
  }
  f.at(gap + 1)
  assert.throws(() => submit(registry, 3, pc, { frontendBuild }), /injected report recovery failure/)
  assert.deepEqual(observation(registry), before)

  for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    f.sql(`DROP TRIGGER deny_recovery_${operation}`)
  }
  f.close(registry)
  const reopened = f.open()
  assert.deepEqual(observation(reopened), before)
  accept(reopened, 3, pc, { frontendBuild })
  const after = detail(reopened)
  assert.equal(after.lastReportAt, iso(gap + 1))
  assert.equal(after.version, '1.0.3')
  assert.deepEqual(after.frontendBuild, { ...frontendBuild, receivedAt: iso(gap + 1) })
  assert.deepEqual(after.recentReports[0], {
    sequence: 3, receivedAt: iso(gap + 1), os: 'linux', version: '1.0.3',
  })
  recovery(reopened, 0, gap, gap + 1)
})

for (const [name, table, operation, statement] of [
  ['deletes saved evidence', 'report_recovery', 'UPDATE',
    'DELETE FROM report_recovery WHERE binding = NEW.binding'],
  ['changes a saved timestamp', 'report_recovery', 'UPDATE',
    `UPDATE report_recovery SET confirmed_at = '${iso(gap)}' WHERE binding = NEW.binding`],
  ['adds a side write without changing evidence', 'report_recovery', 'UPDATE',
    'UPDATE report_recovery SET sequence = sequence WHERE binding = NEW.binding'],
  ['deletes evidence during installation update', 'installation', 'UPDATE',
    'DELETE FROM report_recovery'],
  ['deletes evidence during first receipt insert', 'first_receipt', 'INSERT',
    'DELETE FROM report_recovery WHERE binding = NEW.binding'],
]) {
  test(`trigger that ${name} rolls back the report and allows retry after restart`, t => {
    const f = fixture(t)
    const registry = f.open()
    const first = table === 'first_receipt'
    if (!first) establish(f, registry)
    const sequence = first ? 1 : 3
    const received = first ? 0 : gap + 1
    f.at(received)
    const before = observation(registry)
    const frontendBuild = { profile: 'full', terminal: true, clipboard: true }
    f.sql(`
      CREATE TRIGGER damage_recovery AFTER ${operation} ON ${table}
      BEGIN ${statement}; END;
    `)
    assert.throws(() => submit(registry, sequence, pc, { frontendBuild }), unavailable)
    assert.deepEqual(observation(registry), before)

    f.sql('DROP TRIGGER damage_recovery')
    f.close(registry)
    const reopened = f.open()
    assert.deepEqual(observation(reopened), before)
    accept(reopened, sequence, pc, { frontendBuild })
    const device = detail(reopened)
    assert.deepEqual(device.recentReports[0], {
      sequence, receivedAt: iso(received), os: 'linux', version: `1.0.${sequence}`,
    })
    assert.deepEqual(device.frontendBuild, { ...frontendBuild, receivedAt: iso(received) })
    if (first) {
      absent(device)
      f.at(gap)
      accept(reopened, 2)
      recovery(reopened, 0, gap)
    } else {
      recovery(reopened, 0, gap, received)
    }
  })
}

test('persisted evidence at the delay boundary cannot become falsely confirmed', t => {
  const f = fixture(t)
  const registry = f.open()
  establish(f, registry)
  f.close(registry)
  f.sql(`UPDATE report_recovery SET previous_at = '${iso(1)}'`)
  const reopened = f.open()
  f.at(gap + 1)
  assert.throws(() => submit(reopened, 3), unavailable)
  assert.throws(() => detail(reopened), unavailable)

  f.sql(`UPDATE report_recovery SET previous_at = '${iso(0)}'`)
  assert.equal(detail(reopened).lastReportAt, iso(gap))
  assert.deepEqual(detail(reopened).recentReports.map(report => report.sequence), [2, 1])
  recovery(reopened, 0, gap)
  accept(reopened, 3)
  recovery(reopened, 0, gap, gap + 1)
})
