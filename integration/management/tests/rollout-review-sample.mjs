import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { mock } from 'node:test'
import { createRegistry } from '../registry.mjs'
import { createRolloutRetain } from '../registry/rollout-retain.mjs'
import { createRolloutReview } from '../registry/rollout-review.mjs'

export function openRolloutReviewSample() {
  const directory = mkdtempSync(join(tmpdir(), 'rete-rollout-review-'))
  const path = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(path)
  const devices = [...'abcd'].map(letter => ({
    id: `pc-${letter}`, name: letter, site: 's1', generation: 1, fingerprint: letter.repeat(64),
  }))
  const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'fixture', subject: 'admin', sites: [] }
  const other = { ...admin, id: 'other', subject: 'other' }
  const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['s1'] }
  const config = { db: path, devices, members: [admin, other, viewer],
    organization: { id: 'org', label: 'Fleet' }, sites: [{ id: 's1', label: 'Fixture' }] }
  let registry
  const close = () => {
    try { registry?.close() }
    finally {
      try { db.close() }
      finally { rmSync(directory, { recursive: true, force: true }) }
    }
  }

  try {
    registry = createRegistry(config)
    let member = admin
    let allowed = new Set(['s1'])
    const getAccess = () => ({ configured: member, admin: member.role === 'admin', allowed,
      revision: registry.me(member).scopeRevision })
    const options = { db, organizationId: 'org' }
    const retain = createRolloutRetain(options)
    const review = createRolloutReview({ ...options, getAccess })
    const operationId = randomUUID()
    registry.startWatchBatch(admin, { operationId, targets: devices.map(({ id }) =>
      ({ id, editVersion: registry.detail(admin, id).device.editVersion })) })
    const snapshot = retain.capture(getAccess(), { operationId, siteId: 's1', group: null })
    function claim(device) {
      const request = { action: 'claim', id: device.id, generation: device.generation,
        sequence: 1, requestId: randomUUID() }
      return registry.reportLease(device.fingerprint, request)
    }
    function report({ id, generation, fingerprint }) {
      return registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version: '1.0.0' })
    }
    function replace(device) {
      registry.close()
      registry = undefined
      registry = createRegistry({ ...config, devices: devices.map(row => row.id === device.id ? device : row) })
    }
    return { db, devices, admin, other, viewer, operationId, snapshot, review, claim, report, replace, close,
      setAccess(next, sites = ['s1']) { member = next; allowed = new Set(sites) } }
  } catch (error) {
    close()
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const now = Date.parse('2026-05-01T12:00:00.000Z')
  mock.timers.enable({ apis: ['Date'], now })
  try {
    const sample = openRolloutReviewSample()
    try {
      mock.timers.setTime(now + 1000)
      sample.claim(sample.devices[0])
      sample.claim(sample.devices[1])
      sample.report(sample.devices[3])
      mock.timers.setTime(now + 900_000)
      const initial = sample.review.read(sample.operationId)
      const retryId = randomUUID()
      sample.review.confirm(sample.operationId, {
        operationId: retryId, principalId: initial.principalId, scopeRevision: initial.scopeRevision,
        snapshotHash: initial.snapshotHash, reason: 'attempt-expired',
        targets: [{ id: 'pc-b', generation: 1, attempt: 1 }],
      })
      mock.timers.setTime(now + 900_001)
      const recorded = sample.review.read(sample.operationId)
      process.stdout.write(JSON.stringify({ initial, recorded, retryId }))
    } finally {
      sample.close()
    }
  } finally {
    mock.timers.reset()
  }
}
