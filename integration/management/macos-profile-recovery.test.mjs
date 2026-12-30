import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { installationIngress } from './tests/installation-ingress-fixture.mjs'
import { loadMacRecovery, parseMacRecovery } from './tests/macos-profile-recovery/input.mjs'
import './tests/macos-profile-recovery/input-negative.mjs'

const path = process.env.RETE_MAC_RECOVERY_REPORT
const sha256 = process.env.RETE_MAC_RECOVERY_SHA256
const profiles = ['agent', 'controller', 'full']

function snapshot(f) {
  return f.inspect(db => ({
    assignments: db.prepare('SELECT * FROM assignment ORDER BY id').all(),
    installations: db.prepare('SELECT * FROM installation ORDER BY id, generation').all(),
    current: db.prepare('SELECT * FROM report_desktop_build ORDER BY binding').all(),
    history: db.prepare('SELECT * FROM report_history ORDER BY binding, sequence').all(),
  }))
}

function assertReports(state, id, generation, builds) {
  const assignment = state.assignments.find(row => row.id === id)
  assert.equal(assignment?.generation, generation)
  const installation = state.installations.find(row => row.id === id && row.generation === generation)
  const history = state.history
  assert.deepEqual(history.map(row => ({
    binding: row.binding, sequence: row.sequence, os: row.os, version: row.version,
    desktopBuild: JSON.parse(row.desktop_build),
  })), builds.map((desktopBuild, index) => ({
    binding: assignment.binding, sequence: index + 1, os: desktopBuild.os, version: desktopBuild.version,
    desktopBuild,
  })))
  const times = history.map(row => row.received_at)
  for (const time of times) assert.equal(new Date(time).toISOString(), time)
  assert.deepEqual(times, [...times].sort())
  const latest = history.at(-1)
  assert.equal(installation?.active, 1)
  for (const key of ['sequence', 'received_at', 'os', 'version']) assert.equal(installation[key], latest[key])
  assert.deepEqual(state.current.map(row => ({
    binding: row.binding, sequence: row.sequence, desktopBuild: JSON.parse(row.desktop_build),
  })), [{ binding: assignment.binding, sequence: builds.length, desktopBuild: builds.at(-1) }])
}

async function verifyIngress(t, records) {
  for (const [index, profile] of profiles.entries()) {
    await t.test(profile, async t => {
      const f = await installationIngress(t)
      const { id, generation } = f.original
      assert.equal(id, 'pc-1')
      await f.start()
      assert.deepEqual(snapshot(f).history, [])
      const builds = records.slice(index * 3, index * 3 + 3).map(row => row.desktopBuild)
      const submit = async (certificate, sequence, desktopBuild, reportGeneration = generation) => {
        const { response } = await f.exchange('reports', {
          certificate, body: {
            id, generation: reportGeneration, sequence, os: desktopBuild.os,
            version: desktopBuild.version, desktopBuild,
          },
        })
        return response
      }
      for (const [step, build] of builds.entries()) {
        assert.deepEqual(await submit('original', step + 1, build), [200, { accepted: true }])
        assertReports(snapshot(f), id, generation, builds.slice(0, step + 1))
      }
      const saved = snapshot(f)
      assert.deepEqual(await submit('unrelated', 4, builds[2]), [403, { code: 'forbidden' }])
      assert.deepEqual(snapshot(f), saved)
      assert.deepEqual(await submit('original', 4, builds[2], generation + 1), [403, { code: 'forbidden' }])
      assert.deepEqual(snapshot(f), saved)
      for (const sequence of [2, 3]) {
        assert.deepEqual(await submit('original', sequence, builds[1]), [409, { code: 'invalid-sequence' }])
        assert.deepEqual(snapshot(f), saved)
      }

      await f.start()
      const restarted = snapshot(f)
      assert.deepEqual(restarted, saved)
      assertReports(restarted, id, generation, builds)
    })
  }
}

test('synthetic macOS recovery report reaches the registry over mTLS', async t => {
  const records = profiles.flatMap(profile =>
    [['baseline', '0.5.7'], ['restored', '0.5.7'], ['fixed', '0.5.8-local.2']].map(([phase, version]) => ({
      phase,
      desktopBuild: {
        schemaVersion: 1, os: 'macos', profile, version, terminalExcluded: false, microphoneExcluded: false,
      },
    })))
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, records }) + '\n')
  const parsed = parseMacRecovery(bytes, createHash('sha256').update(bytes).digest('hex'))
  assert.deepEqual(parsed, records)
  await verifyIngress(t, parsed)
})

test('verified macOS swap builds reach the registry over mTLS', {
  skip: path === undefined && sha256 === undefined ? 'Supply both private recovery report inputs' : false,
}, async t => {
  await verifyIngress(t, loadMacRecovery(path, sha256))
})
