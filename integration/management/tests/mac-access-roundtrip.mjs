import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRegistry } from '../registry.mjs'
import { createMacPermissionTransition } from '../mac-permission-transition.mjs'

export const common = { arch: 'arm64', space: 'enough', requiredMiB: 128 }

export function macAccessRegistry(t, { db = ':memory:', generation = 2 } = {}) {
  const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
  const device = { id: 'mac-fixture', name: 'Synthetic Mac', site: 'lab', generation, fingerprint: (generation === 2 ? 'a' : 'b').repeat(64) }
  const registry = createRegistry({
    db, devices: [device], members: [admin],
    organization: { id: 'org', label: 'Test' }, sites: [{ id: 'lab', label: 'Lab' }],
  })
  let closed = false
  function close() {
    if (closed) return
    registry.close()
    closed = true
  }
  t.after(close)
  return {
    close,
    body: sequence => ({ id: device.id, generation: device.generation, sequence, version: '1.0.0' }),
    submit: report => registry.report(device.fingerprint, report),
    transition: createMacPermissionTransition({ registry, admin, device }),
  }
}

export function readNativeChecks(path) {
  const checks = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(checks, [
    { screen: false, input: false },
    { screen: false, input: true },
    { screen: false, input: true },
    { screen: false, input: true },
    { screen: true, input: false },
    { screen: true, input: true },
    { screen: true, input: true },
    { screen: true, input: true },
  ])
  return checks
}
