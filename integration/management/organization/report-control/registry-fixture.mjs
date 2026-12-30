import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../../registry.mjs'

export function createReportRegistryFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-workspace-report-'))
  const db = join(directory, 'registry.sqlite')
  const actor = {
    id: 'admin', role: 'admin', label: 'Synthetic admin',
    issuer: 'issuer', subject: 'synthetic-admin', sites: [],
  }
  const target = {
    id: 'target', name: 'Target', site: 's1', generation: 1, fingerprint: 'a'.repeat(64),
  }
  const peer = { ...target, id: 'peer', name: 'Peer', fingerprint: 'b'.repeat(64) }
  const replacement = { ...target, generation: 2, fingerprint: 'c'.repeat(64) }
  let registry

  function open(device) {
    const previous = registry
    registry = undefined
    previous?.close()
    registry = createRegistry({
      db,
      organization: { id: 'org', label: 'Synthetic organization' },
      sites: [{ id: 's1', label: 'Synthetic site' }],
      devices: [device, peer],
      members: [actor],
    })
    return registry
  }

  t.after(() => {
    try {
      registry?.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  const detail = (id = target.id) => registry.detail(actor, id).device
  open(target)
  return {
    actor, target, peer, replacement, detail,
    get registry() { return registry },
    restart(device = target) { return open(device) },
    assignGroup(id, group) {
      registry.assign(actor, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group } })
    },
    report({ id, generation, fingerprint }, sequence) {
      return registry.report(fingerprint, { id, generation, sequence, os: 'windows', version: '1.0.0' })
    },
    storedControl() {
      const reader = new DatabaseSync(db, { readOnly: true })
      try {
        return {
          states: reader.prepare('SELECT * FROM report_control ORDER BY id, generation').all()
            .map(row => ({ ...row })),
          events: reader.prepare('SELECT * FROM report_control_event ORDER BY sequence').all(),
        }
      } finally {
        reader.close()
      }
    },
  }
}
