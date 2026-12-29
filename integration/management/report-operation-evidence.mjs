import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
export const device = {
  id: 'pc1', name: 'Synthetic PC', site: 'a', generation: 1, fingerprint: 'a'.repeat(64), relayPool: 7,
}
export const identity = { id: device.id, generation: device.generation }
const epoch = Date.parse('2026-05-01T00:00:00.000Z')
export const at = offset => new Date(epoch + offset).toISOString()
export const idle = { state: 'idle' }

export function operationFixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-operation-'))
  const db = join(directory, 'registry.sqlite')
  const backup = join(directory, 'backup.sqlite')
  let registry
  let config
  const close = () => {
    registry?.close()
    registry = undefined
  }
  function reopen(options = config) {
    close()
    config = options
    registry = createRegistry({
      db, devices: [device], members: [admin], sites: [{ id: 'a', label: 'Site A' }],
      organization: { id: 'org', label: 'Organization' }, ...options,
    })
  }
  t.after(() => {
    close()
    rmSync(directory, { recursive: true, force: true })
  })
  reopen()

  const view = () => registry.reportWatch(admin, device.id, undefined, true)
  const command = (action, operationId) => registry.reportWatch(admin, device.id, {
    action, operationId, revision: view().revision,
  }).watch
  const lease = (body, fingerprint = device.fingerprint) => registry.reportLease(fingerprint, body)
  return {
    state: join(directory, 'state.json'),
    time: offset => t.mock.timers.setTime(epoch + offset),
    reopen,
    snapshot() {
      close()
      copyFileSync(db, backup)
      reopen()
    },
    restore() {
      close()
      copyFileSync(backup, db)
      reopen()
    },
    withDatabase(operation) {
      const connection = new DatabaseSync(db)
      try {
        return operation(connection)
      } finally {
        connection.close()
      }
    },
    view,
    watch: () => command('start', randomUUID()),
    cancel: operationId => command('cancel', operationId),
    lease,
    claim(sequence) {
      const request = { ...identity, action: 'claim', sequence, requestId: randomUUID() }
      const reply = lease(request)
      const { operationId, attempt } = reply
      const start = { ...request, action: 'start', operationId, attempt }
      return { reply, request, start }
    },
    report(sequence, extras, fingerprint = device.fingerprint) {
      return registry.report(fingerprint, {
        ...identity, sequence, os: 'linux', version: '1.0.0', ...extras,
      })
    },
    readiness: localSequence => registry.reportReadiness(device.fingerprint, { ...identity, localSequence }),
    detail: () => registry.detail(admin, device.id).device,
    relay: () => registry.relayAlerts(admin, new URLSearchParams()).items,
  }
}
