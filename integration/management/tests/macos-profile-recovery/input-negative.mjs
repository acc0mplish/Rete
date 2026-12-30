import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { parseMacRecovery } from './input.mjs'

const profiles = ['agent', 'controller', 'full']
const phases = [
  ['baseline', '0.5.7'],
  ['restored', '0.5.7'],
  ['fixed', '0.5.8-local.2'],
]
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const raw = text => Buffer.from(text, 'utf8')
const encode = value => raw(`${JSON.stringify(value)}\n`)

function report() {
  return {
    schemaVersion: 1,
    records: profiles.flatMap(profile => phases.map(([phase, version]) => ({
      phase,
      desktopBuild: {
        schemaVersion: 1, os: 'macos', profile, version,
        terminalExcluded: false, microphoneExcluded: false,
      },
    }))),
  }
}

function rejects(bytes) {
  assert.throws(() => parseMacRecovery(bytes, sha256(bytes)), /Invalid macOS recovery report/)
}

test('accepts the ordered nine-row macOS recovery report', () => {
  const expected = report()
  const bytes = encode(expected)
  const records = parseMacRecovery(bytes, sha256(bytes))
  assert.equal(records.length, 9)
  assert.deepEqual(records, expected.records)
})

test('rejects a mismatched or incorrectly encoded SHA-256', () => {
  const bytes = encode(report())
  const digest = sha256(bytes)
  assert.throws(() => parseMacRecovery(bytes, sha256(bytes.subarray(0, -1))))
  assert.throws(() => parseMacRecovery(bytes, '0'.repeat(64)))
  assert.throws(() => parseMacRecovery(bytes, digest.toUpperCase()))
  assert.throws(() => parseMacRecovery(bytes, digest.slice(1)))
})

test('rejects structurally malformed data instead of reporting success', () => {
  const valid = report()
  const text = JSON.stringify(valid)
  const malformed = [
    raw('\n'),
    raw('{\n'),
    raw(`${text}\n{}\n`),
    raw(text),
    raw('null\n'),
    raw('[]\n'),
    raw(`${JSON.stringify({ ...valid, schemaVersion: 2 })}\n`),
    raw(`${JSON.stringify({ ...valid, records: null })}\n`),
    raw(`${JSON.stringify({ ...valid, records: 'nine' })}\n`),
    raw(`${JSON.stringify({ ...valid, records: [null] })}\n`),
    raw(`${JSON.stringify({ ...valid, records: Array(9).fill(null) })}\n`),
    Buffer.concat([Buffer.from([0xff]), raw('\n')]),
  ]
  for (const bytes of malformed) rejects(bytes)
})

test('rejects duplicate JSON keys at report, record, and build levels', () => {
  const text = JSON.stringify(report())
  const duplicate = (needle) => {
    const bytes = raw(`${text.replace(needle, `${needle}${needle}`)}\n`)
    assert.notEqual(bytes.length, text.length + 1, `duplicate not injected for ${needle}`)
    rejects(bytes)
  }
  duplicate('"schemaVersion":1,')
  duplicate('"phase":"baseline",')
  duplicate('"terminalExcluded":false,')
})

test('rejects missing, repeated, and out-of-order records', () => {
  const missingRow = report()
  missingRow.records.pop()
  const missingPhase = report()
  delete missingPhase.records[0].phase
  const missingBuild = report()
  delete missingBuild.records[0].desktopBuild
  const missingField = report()
  delete missingField.records[0].desktopBuild.microphoneExcluded
  const repeated = report()
  repeated.records[1] = structuredClone(repeated.records[0])
  const repeatedFirst = report()
  repeatedFirst.records.push(structuredClone(repeatedFirst.records[8]))
  const phaseOrder = report()
  ;[phaseOrder.records[0], phaseOrder.records[1]] =
    [phaseOrder.records[1], phaseOrder.records[0]]
  const profileOrder = report()
  ;[profileOrder.records[2], profileOrder.records[3]] =
    [profileOrder.records[3], profileOrder.records[2]]
  for (const value of [
    missingRow, missingPhase, missingBuild, missingField, repeated, repeatedFirst,
    phaseOrder, profileOrder,
  ]) rejects(encode(value))
})

test('rejects wrong OS, version, phase, profile, schema, and exclusion values', () => {
  const mutations = [
    [0, record => { record.desktopBuild.os = 'linux' }],
    [1, record => { record.desktopBuild.os = 'windows' }],
    [0, record => { record.desktopBuild.version = '0.5.8-local.2' }],
    [1, record => { record.desktopBuild.version = '0.5.7-local.1' }],
    [2, record => { record.desktopBuild.version = '0.5.7' }],
    [3, record => { record.phase = 'rollback' }],
    [4, record => { record.phase = 'Baseline' }],
    [5, record => { record.desktopBuild.profile = 'agent' }],
    [6, record => { record.desktopBuild.profile = 'server' }],
    [7, record => { record.desktopBuild.schemaVersion = 2 }],
    [8, record => { record.desktopBuild.terminalExcluded = true }],
    [0, record => { record.desktopBuild.microphoneExcluded = true }],
    [1, record => { record.desktopBuild.terminalExcluded = 0 }],
  ]
  for (const [index, mutate] of mutations) {
    const value = report()
    mutate(value.records[index])
    rejects(encode(value))
  }
})

test('rejects unauthorized fields at report, record, and build levels', () => {
  const top = report()
  top.extra = true
  const record = report()
  record.records[0].extra = true
  const build = report()
  build.records[0].desktopBuild.extra = true
  for (const value of [top, record, build]) rejects(encode(value))
})

test('throws without echoing sentinel data in error messages', () => {
  const sentinel = 'SENTINEL_MAC_7f3a9c'
  const top = report()
  top[sentinel] = sentinel
  const build = report()
  build.records[0].desktopBuild[sentinel] = sentinel
  const malformed = raw(`{"schemaVersion":1,"records":[${JSON.stringify(sentinel)}]}\n`)
  for (const bytes of [encode(top), encode(build), malformed]) {
    assert.throws(() => parseMacRecovery(bytes, sha256(bytes)), error => {
      assert.ok(error instanceof Error)
      assert.ok(!error.message.includes(sentinel))
      return true
    })
  }
})
