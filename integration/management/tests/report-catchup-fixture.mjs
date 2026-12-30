// Isolated synthetic catch-up fixture. Reuses the throughput device set.
// No network, live data, or shared database path is used.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLoadFixture, siteA, siteB } from './report-throughput-fixture.mjs'
import { createRegistry } from '../registry.mjs'

export function createCatchupFixture() {
  const baseline = createLoadFixture()
  const { admin, viewers } = baseline
  const devices = baseline.devices.map(device => ({ ...device }))
  const members = [admin, viewers[siteA], viewers[siteB]].map(member => ({
    ...member,
    sites: [...member.sites],
  }))
  baseline.close()
  const base = process.env.TMPDIR || tmpdir()
  const directory = mkdtempSync(join(base, 'rete-report-catchup-'))
  const config = {
    db: join(directory, 'catchup.sqlite'),
    organization: { id: 'report-catchup', label: 'Synthetic catch-up' },
    sites: [{ id: siteA, label: 'Lab A' }, { id: siteB, label: 'Lab B' }],
    members,
    devices,
    syntheticDeviceAudits: true,
  }
  let registry
  function openRegistry() {
    if (registry) throw new Error('catch-up registry already open')
    registry = createRegistry(config)
  }
  function closeRegistry() {
    if (!registry) throw new Error('catch-up registry already closed')
    registry.close()
    registry = undefined
  }
  try {
    openRegistry()
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
  return {
    get registry() { return registry },
    directory,
    closeRegistry,
    openRegistry,
    admin,
    devices,
    close() {
      try {
        if (registry) closeRegistry()
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
  }
}
