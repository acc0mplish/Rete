// Synthetic local load fixture for report-throughput.mjs. No network or live data.
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRegistry } from '../registry.mjs'

export const deviceCount = 1200
export const siteA = 'lab-a'
export const siteB = 'lab-b'
export const siteADeviceCount = 600
const generation = 1

export function phasePlans(full) {
  return full
    ? [{ seconds: 3600, rate: 20 }, { seconds: 300, rate: 100 }]
    : [{ seconds: 5, rate: 20 }, { seconds: 5, rate: 100 }]
}

export function createLoadFixture() {
  const base = process.env.TMPDIR || tmpdir()
  const directory = mkdtempSync(join(base, 'rete-report-throughput-'))
  const members = [
    {
      id: 'admin', label: 'Load admin', role: 'admin',
      issuer: 'https://issuer.example.invalid', subject: 'load-admin', sites: [siteA, siteB],
    },
    {
      id: 'viewer-a', label: 'Site A viewer', role: 'viewer',
      issuer: 'https://issuer.example.invalid', subject: 'load-viewer-a', sites: [siteA],
    },
    {
      id: 'viewer-b', label: 'Site B viewer', role: 'viewer',
      issuer: 'https://issuer.example.invalid', subject: 'load-viewer-b', sites: [siteB],
    },
  ]
  const devices = Array.from({ length: deviceCount }, (_, index) => {
    const number = index + 1
    const id = `pc-${String(number).padStart(4, '0')}`
    return {
      id,
      name: id,
      site: index < siteADeviceCount ? siteA : siteB,
      generation,
      fingerprint: createHash('sha256').update(`synthetic-rete-load-${id}`).digest('hex'),
    }
  })
  let registry
  try {
    registry = createRegistry({
      db: join(directory, 'throughput.sqlite'),
      organization: { id: 'report-throughput', label: 'Synthetic throughput load' },
      sites: [{ id: siteA, label: 'Lab A' }, { id: siteB, label: 'Lab B' }],
      members,
      devices,
    })
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    throw error
  }
  const [admin, viewerA, viewerB] = members
  return {
    registry,
    admin,
    viewers: { [siteA]: viewerA, [siteB]: viewerB },
    devices,
    close() {
      try {
        registry.close()
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    },
  }
}
