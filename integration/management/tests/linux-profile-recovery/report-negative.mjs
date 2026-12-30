import assert from 'node:assert/strict'
import test from 'node:test'
import { installationIngress } from '../installation-ingress-fixture.mjs'
import { currentBuild, submitBuild } from './report.mjs'

const initial = Object.freeze({
  schemaVersion: 1, os: 'linux', profile: 'full', version: '0.5.7-local.2',
  microphoneExcluded: true, terminalExcluded: true,
})
const recovered = Object.freeze({ ...initial, profile: 'agent', version: '0.5.7' })

function target({ id, generation }, desktopBuild) {
  return { targetId: id, generation, root: { desktopBuild } }
}

function observeReport(f) {
  let status
  const ingress = {
    inspect: f.inspect,
    async exchange(path, options) {
      const result = await f.exchange(path, options)
      status = result.response[0]
      return result
    },
  }
  return {
    async reject(certificate, node, sequence, expectedStatus) {
      status = undefined
      assert.equal(await submitBuild(ingress, certificate, node, sequence), false)
      assert.equal(status, expectedStatus)
    },
  }
}

test('recovery build reports reject wrong certificates, identities, and replays', async t => {
  const f = await installationIngress(t)
  await f.start()
  let build = initial
  const original = target(f.original, () => build)
  const unrelated = target(f.unrelated, () => initial)
  const report = observeReport(f)

  assert.equal(currentBuild(f, original), null)
  assert.equal(await submitBuild(f, 'original', original, 1), true)
  assert.deepEqual(currentBuild(f, original), { sequence: 1, desktopBuild: initial })

  build = null
  await report.reject('original', original, 2, undefined)
  build = recovered
  await report.reject('unrelated', original, 2, 403)
  await report.reject('original', unrelated, 2, 403)
  await report.reject('original', original, 1, 409)
  assert.deepEqual(currentBuild(f, original), { sequence: 1, desktopBuild: initial })
  assert.equal(currentBuild(f, unrelated), null)

  assert.equal(await submitBuild(f, 'original', original, 2), true)
  assert.deepEqual(currentBuild(f, original), { sequence: 2, desktopBuild: recovered })
})

test('recovery build readback is scoped to the replacement generation', async t => {
  const f = await installationIngress(t)
  await f.start()
  const original = target(f.original, () => initial)
  const replacement = target(f.replacement, () => recovered)
  const report = observeReport(f)
  assert.equal(await submitBuild(f, 'original', original, 1), true)
  f.lifecycle(f.original, 'pause')
  await f.start([f.replacement])
  assert.equal(f.lifecycle(f.replacement).enrollment.status, 're-enrolled')

  assert.equal(currentBuild(f, original), null)
  assert.equal(currentBuild(f, replacement), null)
  await report.reject('original', replacement, 1, 403)
  await report.reject('replacement', original, 2, 403)
  assert.equal(currentBuild(f, replacement), null)
  assert.equal(await submitBuild(f, 'replacement', replacement, 1), true)
  assert.deepEqual(currentBuild(f, replacement), { sequence: 1, desktopBuild: recovered })
  assert.equal(currentBuild(f, original), null)
})

test('accepted recovery build report still requires matching SQLite evidence', async t => {
  const f = await installationIngress(t)
  await f.start()
  const original = target(f.original, () => initial)
  assert.equal(await submitBuild(f, 'original', original, 1), true)

  let madeStale = false
  const ingress = {
    inspect: f.inspect,
    async exchange(path, options) {
      const result = await f.exchange(path, options)
      assert.deepEqual(result.response, [200, { accepted: true }])
      const { changes } = f.inspect(db => db.prepare(`
        UPDATE report_desktop_build SET sequence = ?
        WHERE sequence = ? AND binding = (SELECT binding FROM assignment WHERE id = ? AND generation = ?)
      `).run(1, 2, original.targetId, original.generation))
      assert.equal(changes, 1)
      madeStale = true
      return result
    },
  }
  assert.equal(await submitBuild(ingress, 'original', original, 2), false)
  assert.equal(madeStale, true)
  assert.equal(currentBuild(f, original), null)
})

test('recovery build readback rejects ambiguous history JSON', async t => {
  const f = await installationIngress(t)
  await f.start()
  const original = target(f.original, () => initial)
  assert.equal(await submitBuild(f, 'original', original, 1), true)
  const duplicate = JSON.stringify(initial).replace('{', '{"schemaVersion":1,')
  const { changes } = f.inspect(db => db.prepare(`
    UPDATE report_history SET desktop_build = ?
    WHERE sequence = ? AND binding = (SELECT binding FROM assignment WHERE id = ? AND generation = ?)
  `).run(duplicate, 1, original.targetId, original.generation))
  assert.equal(changes, 1)
  assert.equal(currentBuild(f, original), null)
})
