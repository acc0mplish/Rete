import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const device = { id: 'pc1', site: 'a', generation: 1, fingerprint: 'a'.repeat(64), name: 'Office PC' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewers = ['a', 'b'].map(site => ({
  id: site, role: 'viewer', label: site, issuer: 'issuer', subject: site, sites: [site],
}))
const preflight = {
  arch: 'arm64', requiredMiB: 128, space: 'enough',
  session: 'wayland', capture: 'approval-required', input: 'unknown',
}
const frontendBuild = { profile: 'full', terminal: true, clipboard: false }
const windowsService = {
  arch: 'x64', requiredMiB: 128, space: 'enough',
  install: 'system', service: 'running', tray: 'stopped', session: 'active',
}
const policyObservation = { terminal: { version: 7, local: 'allow', effective: 'approval_required' } }
const report = (sequence, evidence = {}) => ({
  id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0', ...evidence,
})
const detail = (registry, member = admin) => registry.detail(member, device.id).device

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-preflight-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'fleet.sqlite')
  return {
    open(inspect, devices = [device]) {
      const registry = createRegistry({
        db, devices, organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        members: [admin, ...viewers],
      })
      try {
        return inspect(registry)
      } finally {
        registry.close()
      }
    },
    sql(inspect) {
      const connection = new DatabaseSync(db)
      try {
        return inspect(connection)
      } finally {
        connection.close()
      }
    },
  }
}

test('latest preflight is scoped to detail and survives restart until an accepted omission', t => {
  const { open, sql } = fixture(t)
  const snapshot = open(registry => {
    assert.equal(Object.hasOwn(detail(registry), 'preflight'), false)
    assert.deepEqual(registry.report(device.fingerprint, report(1, { preflight, frontendBuild })), { accepted: true })
    const observed = detail(registry, viewers[0])
    assert.match(observed.lastReportAt, /^\d{4}-\d{2}-\d{2}T.*Z$/)
    assert.deepEqual(observed.preflight, { ...preflight, receivedAt: observed.lastReportAt })
    assert.deepEqual(observed.frontendBuild, { ...frontendBuild, receivedAt: observed.lastReportAt })
    assert.deepEqual(observed.recentReports, [{
      sequence: 1, os: 'linux', version: '1.0.0', receivedAt: observed.lastReportAt,
    }])
    assert.throws(() => detail(registry, viewers[1]), { status: 404, code: 'not-found' })
    const [listed] = registry.list(admin, new URLSearchParams()).items
    assert.equal(Object.hasOwn(listed, 'preflight'), false)
    return observed.preflight
  })

  open(registry => {
    assert.throws(() => registry.report(device.fingerprint, report(1)), { status: 409, code: 'invalid-sequence' })
    assert.throws(() => registry.report('b'.repeat(64), report(2)), { status: 403, code: 'forbidden' })
    assert.throws(() => registry.report(device.fingerprint, report(2, { preflight: null })), {
      status: 400, code: 'invalid-report',
    })
    assert.deepEqual(detail(registry).preflight, snapshot)
    registry.report(device.fingerprint, report(2, { frontendBuild }))
    assert.equal(Object.hasOwn(detail(registry), 'preflight'), false)
    assert.deepEqual(sql(db => db.prepare('SELECT * FROM report_preflight').all()), [])
  })
  open(registry => assert.equal(Object.hasOwn(detail(registry), 'preflight'), false))
})

for (const [transition, devices] of [
  ['site move', [{ ...device, site: 'b' }]],
  ['replacement', [{ ...device, generation: 2, fingerprint: 'b'.repeat(64) }]],
  ['retirement', []],
]) {
  test(`${transition} removes the stored preflight`, t => {
    const { open, sql } = fixture(t)
    open(registry => registry.report(device.fingerprint, report(1, { preflight })))
    open(registry => {
      assert.deepEqual(sql(db => db.prepare('SELECT * FROM report_preflight').all()), [])
      if (devices.length) assert.equal(Object.hasOwn(detail(registry), 'preflight'), false)
      else assert.throws(() => detail(registry), { status: 404, code: 'not-found' })
    }, devices)
  })
}

const linuxReport = { preflight: { ...preflight, capture: 'blocked' }, policyObservation }
const historyUpdate = change => `
  UPDATE report_history SET ${change} WHERE binding = NEW.binding AND sequence = NEW.sequence;
`
const currentUpdate = change => `UPDATE report_preflight SET ${change} WHERE binding = NEW.binding;`

for (const [fault, event, statement, evidence = linuxReport, seed = true] of [
  ['Windows install rewrite', 'AFTER INSERT ON report_preflight',
    currentUpdate("preflight = json_set(preflight, '$.install', 'user', '$.service', 'not-applicable')"),
    { os: 'windows', preflight: windowsService }, false],
  ['Wayland portal rewrite', 'AFTER UPDATE ON report_preflight',
    currentUpdate("preflight = json_set(preflight, '$.capture', 'available')")],
  ['unsafe current sequence', 'AFTER UPDATE ON report_preflight',
    currentUpdate('sequence = 9223372036854775807')],
  ['history evidence rewrite', 'AFTER INSERT ON report_history',
    historyUpdate("preflight = json_set(preflight, '$.capture', 'available')")],
  ['missing latest history', 'AFTER INSERT ON report_history',
    'DELETE FROM report_history WHERE binding = NEW.binding AND sequence = NEW.sequence;'],
  ['history sequence rewrite', 'AFTER INSERT ON report_history',
    historyUpdate('sequence = 9223372036854775807')],
  ['history timestamp rewrite', 'AFTER INSERT ON report_history',
    historyUpdate("received_at = '2000-01-01T00:00:00.000Z'")],
  ['history OS rewrite', 'AFTER INSERT ON report_history', historyUpdate("os = 'windows'")],
  ['history version rewrite', 'AFTER INSERT ON report_history', historyUpdate("version = '9.0.0'")],
  ['history origin rewrite', 'AFTER INSERT ON report_history', historyUpdate("preflight_origin = 'legacy'")],
  ['SQL NULL for omitted history evidence', 'AFTER INSERT ON report_history', historyUpdate('preflight = NULL'), {}],
  ['ignored omission delete', 'BEFORE DELETE ON report_preflight', 'SELECT RAISE(IGNORE);', {}],
  ['late current rewrite', 'AFTER INSERT ON report_policy_observation',
    currentUpdate("preflight = json_set(preflight, '$.capture', 'available')")],
  ['late installation OS rewrite', 'AFTER INSERT ON report_policy_observation',
    "UPDATE installation SET os = 'windows' WHERE id = 'pc1';"],
  ['late installation version rewrite', 'AFTER INSERT ON report_policy_observation',
    "UPDATE installation SET version = '9.0.0' WHERE id = 'pc1';"],
]) {
  test(`${fault} rejects the report, rolls back all writes and allows the same sequence`, t => {
    const { open, sql } = fixture(t)
    const snapshot = () => sql(db => ({
      installation: db.prepare('SELECT * FROM installation ORDER BY id').all(),
      current: db.prepare('SELECT * FROM report_preflight ORDER BY binding').all(),
      history: db.prepare('SELECT * FROM report_history ORDER BY binding, sequence').all(),
    }))
    const next = report(seed ? 2 : 1, { version: '2.0.0', ...evidence })
    open(registry => {
      if (seed) {
        assert.deepEqual(registry.report(device.fingerprint, report(1, { preflight })), { accepted: true })
      }
      const before = snapshot()
      sql(db => db.exec(`CREATE TRIGGER test_preflight_drift ${event} BEGIN ${statement} END;`))
      assert.throws(() => registry.report(device.fingerprint, next), { status: 503, code: 'unavailable' })
      assert.deepEqual(snapshot(), before)

      sql(db => db.exec('DROP TRIGGER test_preflight_drift'))
      assert.deepEqual(registry.report(device.fingerprint, next), { accepted: true })
      const { installation: [saved], current, history } = snapshot()
      assert.deepEqual([saved.sequence, saved.os, saved.version], [next.sequence, next.os, next.version])
      assert.deepEqual(history.slice(0, -1), before.history)
      const latest = history.at(-1)
      assert.deepEqual(
        [latest.sequence, latest.received_at, latest.os, latest.version, latest.preflight_origin, latest.preflight],
        [next.sequence, saved.received_at, next.os, next.version, 'reported', JSON.stringify(next.preflight ?? null)],
      )
      assert.deepEqual(current.map(({ binding, sequence, preflight }) => [binding, sequence, preflight]),
        next.preflight ? [[latest.binding, next.sequence, latest.preflight]] : [])
    })
  })
}

test('Windows system service and tray share one sequence and preserve history after sign-out', t => {
  const { open, sql } = fixture(t)
  const serviceReport = report(1, { os: 'windows', preflight: windowsService })
  const trayReport = { ...serviceReport, preflight: { ...windowsService, tray: 'running' } }
  const signedOut = { ...windowsService, session: 'signed-out' }
  const readHistory = registry => registry.detail(admin, device.id, false, false, false, false, true).device

  const first = open(registry => {
    assert.deepEqual(registry.report(device.fingerprint, serviceReport), { accepted: true })
    const accepted = readHistory(registry)
    assert.throws(() => registry.report(device.fingerprint, trayReport), { status: 409, code: 'invalid-sequence' })
    const afterDuplicate = readHistory(registry)
    assert.deepEqual(afterDuplicate.preflight, accepted.preflight)
    assert.deepEqual(afterDuplicate.recentReports, accepted.recentReports)
    assert.deepEqual(afterDuplicate.preflightHistory, accepted.preflightHistory)
    assert.deepEqual(accepted.preflight, { ...windowsService, receivedAt: accepted.lastReportAt })
    assert.equal(accepted.preflightHistory.length, 1)
    return accepted.preflightHistory[0]
  })

  open(registry => {
    assert.deepEqual(registry.report(device.fingerprint, { ...serviceReport, sequence: 2, preflight: signedOut }),
      { accepted: true })
    const actual = readHistory(registry)
    assert.equal(actual.id, device.id)
    const saved = sql(db => db.prepare('SELECT generation, sequence FROM installation WHERE id = ?').get(device.id))
    assert.deepEqual([saved.generation, saved.sequence], [device.generation, 2])
    assert.deepEqual(actual.preflight, { ...signedOut, receivedAt: actual.lastReportAt })
    assert.deepEqual(actual.preflightHistory, [{
      sequence: 2, preflight: { ...signedOut, receivedAt: actual.lastReportAt },
    }, first])
  })
})

for (const [operation, evidence] of [
  ['UPDATE', { preflight: { ...preflight, space: 'insufficient' } }],
  ['DELETE', {}],
]) {
  test(`preflight ${operation} failure rolls back the report and permits retry`, t => {
    const { open, sql } = fixture(t)
    const next = report(2, evidence)
    open(registry => {
      registry.report(device.fingerprint, report(1, { preflight, frontendBuild }))
      const before = detail(registry)
      sql(db => db.exec(`
        CREATE TRIGGER test_preflight_failure BEFORE ${operation} ON report_preflight
        BEGIN SELECT RAISE(ABORT, 'injected preflight failure'); END;
      `))
      assert.throws(() => registry.report(device.fingerprint, next), /injected preflight failure/)
      const actual = detail(registry)
      for (const key of ['preflight', 'frontendBuild', 'lastReportAt', 'recentReports']) {
        assert.deepEqual(actual[key], before[key])
      }
      sql(db => db.exec('DROP TRIGGER test_preflight_failure'))
      assert.deepEqual(registry.report(device.fingerprint, next), { accepted: true })
      const retried = detail(registry)
      assert.deepEqual(retried.preflight, evidence.preflight && {
        ...evidence.preflight, receivedAt: retried.lastReportAt,
      })
    })
  })
}
