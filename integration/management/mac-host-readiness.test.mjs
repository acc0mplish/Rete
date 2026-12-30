import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { composeMacHostReadinessReport } from './mac-permission-report.mjs'
import { common, macAccessRegistry } from './tests/mac-access-roundtrip.mjs'

function assertAccepted(result, diagnosis, changes) {
  assert.equal(result.accepted, true)
  const { screen, input } = diagnosis
  assert.deepEqual(result.state.diagnosis, { screen, input })
  assert.deepEqual(result.state.availability, { viewing: screen === 'granted', input: input === 'granted' })
  assert.deepEqual(result.state.actualUse, { viewing: 'unverified', input: 'unverified' })
  if (changes) assert.deepEqual(result.state.changes, changes)
}

test('scoped readiness uses the existing report and rejects malformed or mismatched diagnoses', t => {
  const { body, transition } = macAccessRegistry(t)
  const scope = { id: 'mac-fixture', generation: 2, sequence: 1 }
  const diagnosis = { scope, screen: 'denied', input: 'restart-required' }
  for (const invalid of [
    null,
    { ...diagnosis, screen: true },
    { ...diagnosis, input: 'relaunch' },
    { ...diagnosis, evidence: [] },
    { ...diagnosis, scope: { ...scope, id: 'other' } },
    { ...diagnosis, scope: { ...scope, sequence: 2 } },
    { ...diagnosis, scope: { ...scope, generation: 1 } },
  ]) {
    assert.throws(() => composeMacHostReadinessReport(body(1), common, invalid),
      { status: 400, code: 'invalid-report' })
  }
  assert.equal(transition.state().awaitingReport, true)
  const report = composeMacHostReadinessReport(body(1), common, diagnosis)
  assert.deepEqual(report, {
    ...body(1), os: 'macos', preflight: { ...common, screen: 'denied', input: 'restart-required' },
  })
  assertAccepted(transition.submitReadiness(body(1), common, diagnosis), diagnosis)
})

const nativeFixture = process.env.RETE_MAC_HOST_READINESS_FIXTURE
test('exact Rust readiness output round-trips across rechecks and replacement', {
  skip: nativeFixture === undefined && 'set RETE_MAC_HOST_READINESS_FIXTURE to the Rust export',
}, t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 30) })
  const cases = JSON.parse(readFileSync(nativeFixture, 'utf8'))
  const expected = [
    ['initial', 2, 1, 'granted', 'granted'],
    ['denied-restart', 2, 2, 'denied', 'restart-required'],
    ['mismatch', 2, 3, 'unknown', 'restart-required'],
    ['restored', 2, 4, 'granted', 'granted'],
    ['stale', 2, 5, 'granted', 'unknown'],
    ['replacement', 3, 1, 'unknown', 'granted'],
    ['replacement-restored', 3, 2, 'granted', 'granted'],
  ]
  assert.deepEqual(cases, expected.map(([name, generation, sequence, screen, input]) =>
    [name, { scope: { id: 'mac-fixture', generation, sequence }, screen, input }]))

  const directory = mkdtempSync(join(tmpdir(), 'rete-mac-host-readiness-'))
  const db = join(directory, 'registry.sqlite')
  const first = macAccessRegistry(t, { db })
  let replacement
  t.after(() => {
    first.close()
    replacement?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const submit = (fixture, index, changes) => {
    const [, diagnosis] = cases[index]
    const body = fixture.body(diagnosis.scope.sequence)
    assertAccepted(fixture.transition.submitReadiness(body, common, diagnosis), diagnosis, changes)
  }
  submit(first, 0)
  submit(first, 1, { screen: 'revoked', input: 'changed' })
  const denied = composeMacHostReadinessReport(first.body(2), common, cases[1][1])
  submit(first, 2, { screen: 'changed', input: 'same' })
  submit(first, 3, { screen: 'changed', input: 'recovered' })
  submit(first, 4)
  assert.equal(first.transition.submit(denied).reason, 'out-of-order-report')
  assert.deepEqual(first.transition.state().availability, { viewing: true, input: false })
  first.close()

  replacement = macAccessRegistry(t, { db, generation: 3 })
  assert.equal(replacement.transition.state().awaitingReport, true)
  assert.deepEqual(replacement.transition.state().diagnosis, { screen: 'unknown', input: 'unknown' })
  assert.equal(replacement.transition.submit(denied).reason, 'stale-generation')
  assert.throws(() => composeMacHostReadinessReport(replacement.body(1), common, cases[0][1]),
    { status: 400, code: 'invalid-report' })
  assert.deepEqual(replacement.transition.state().availability, { viewing: false, input: false })
  submit(replacement, 5, { screen: 'incomparable', input: 'incomparable' })
  submit(replacement, 6, { screen: 'changed', input: 'same' })
})
