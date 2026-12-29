import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAuditLifecycle } from '../audit-lifecycle.mjs'
import { createRegistry } from '../registry.mjs'
import { admin, device, start, viewer } from './relay-alerts-fixture.mjs'

export const day = 86_400_000
export const login = '1'.repeat(32)
export const operator = { ...admin, issuer: 'prd542-operator-issuer', subject: 'prd542-operator-subject' }
export const remoteViewer = { ...viewer, id: 'remote-viewer', subject: 'remote-viewer', sites: ['b'] }
export const foreignOperator = { ...operator, issuer: 'prd542-foreign-issuer' }
export const target = device(1)
export const neighbor = device(2, 20, 'b')
export const scope = { organization: 'privacy-org', id: target.id, generation: target.generation }
export const query = { id: scope.id, generation: scope.generation, from: start, until: start + day + 1 }

export function privacyFixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const dir = mkdtempSync(join(tmpdir(), 'rete-audit-privacy-'))
  const connections = []
  t.after(() => {
    for (const connection of connections.reverse()) connection.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const keep = connection => {
    connections.push(connection)
    return connection
  }
  const open = (organization, actor, devices, members) => {
    const db = join(dir, organization + '.sqlite')
    const registry = keep(createRegistry({
      db, organization: { id: organization, label: 'Synthetic organization' },
      sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
      devices, members: [actor, ...members], syntheticDeviceAudits: true,
    }))
    for (const { id } of devices) {
      const { editVersion } = registry.detail(actor, id).device
      registry.assign(actor, { targets: [{ id, editVersion }], changes: { group: 'Synthetic group' } })
    }
    return { registry, db }
  }
  const local = open(scope.organization, operator, [target, neighbor], [viewer, remoteViewer])
  const foreign = open('foreign-org', foreignOperator, [target], [])
  const db = keep(new DatabaseSync(local.db))
  const ledger = keep(new DatabaseSync(join(dir, 'witness.sqlite')))
  return {
    db, ledger, foreign: foreign.registry.auditQueries,
    audit: local.registry.auditQueries,
    lifecycle: createAuditLifecycle(ledger, db),
    submit(first, records, { fingerprint, id, generation } = target) {
      return local.registry.deviceAudit(fingerprint, { id, generation, first, records })
    },
    records() {
      return db.prepare('SELECT * FROM device_audit_records ORDER BY id, sequence').all()
    },
    receipts() {
      return db.prepare('SELECT * FROM audit_export_receipts ORDER BY rowid').all()
    },
  }
}
