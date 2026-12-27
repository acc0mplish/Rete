import assert from 'node:assert/strict'
import test from 'node:test'
import { validPreflight } from './registry/preflight.mjs'
import { validateReport } from './registry/validation.mjs'

const common = { arch: 'x64', requiredMiB: 1, space: 'unknown' }
const windows = { ...common, install: 'user', service: 'not-applicable', tray: 'stopped', session: 'signed-out' }
const macos = { ...common, arch: 'arm64', requiredMiB: 1048576, screen: 'restart-required', input: 'granted' }
const linux = { ...common, arch: 'other', session: 'wayland', capture: 'approval-required', input: 'available' }

test('preflight accepts exact platform shapes and valid field combinations', () => {
  for (const [os, evidence] of [
    ['windows', windows],
    ['windows', { ...windows, install: 'system', service: 'missing' }],
    ['windows', { ...windows, install: 'unknown', service: 'unknown' }],
    ['macos', macos],
    ['linux', linux],
    ['linux', { ...linux, session: 'headless', capture: 'blocked', input: 'unknown' }],
    ['linux', { ...linux, session: 'x11', capture: 'available' }],
  ]) {
    assert.equal(validPreflight(os, evidence), true, os)
  }
})

test('preflight rejects invalid shapes, values, and platform combinations', () => {
  const missingCapture = { ...common, session: 'wayland', input: 'available' }
  for (const [os, evidence] of [
    ['windows', { ...windows, service: 'running' }],
    ['windows', { ...windows, install: 'system' }],
    ['windows', { ...windows, install: 'unknown', service: 'missing' }],
    ['macos', { ...macos, input: 'available' }],
    ['macos', windows],
    ['linux', missingCapture],
    ['linux', { ...linux, session: 'unknown' }],
    ['linux', { ...linux, session: 'x11', capture: 'available', input: 'approval-required' }],
    ['linux', { ...linux, session: 'headless', capture: 'blocked' }],
    ['linux', { ...linux, session: 'headless', capture: 'available', input: 'blocked' }],
    ['linux', { ...linux, screen: 'unknown' }],
    ['linux', { ...linux, [Symbol('extra')]: true }],
    ['linux', Object.create(linux)],
    ['linux', { ...linux, arch: ['other'] }],
    ['linux', { ...linux, space: 'free' }],
    ['linux', null],
    ['linux', []],
    ['toString', linux],
    ...[0, 1.5, 1048577, Infinity, Number.MAX_SAFE_INTEGER + 1, '1'].map(requiredMiB =>
      ['linux', { ...linux, requiredMiB }]),
  ]) {
    assert.equal(validPreflight(os, evidence), false, os)
  }
})

test('registry validation accepts preflight independently of legacy evidence', () => {
  const report = { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' }
  const features = { profile: 'controller', modules: { 'core.host': 'not-applicable' } }
  const frontendBuild = { profile: 'full', terminal: true, clipboard: true }
  assert.doesNotThrow(() => validateReport(report))
  for (const evidence of [{}, { features }, { frontendBuild }]) {
    assert.doesNotThrow(() => validateReport({ ...report, ...evidence, preflight: linux }))
  }
  for (const body of [
    { ...report, preflight: undefined },
    { ...report, preflight: windows },
    { ...report, preflight: linux, extra: true },
    { ...report, preflight: linux, features, frontendBuild },
  ]) {
    assert.throws(() => validateReport(body), { status: 400, code: 'invalid-report' })
  }
})
