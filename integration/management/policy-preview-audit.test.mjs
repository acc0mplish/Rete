import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = {
  id: 'admin', issuer: 'https://localhost:9445', subject: 'admin', role: 'admin', sites: ['s1'],
}
const device = { id: 'pc1', name: 'Office', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const changeInstallation = "UPDATE installation SET sequence = sequence + 1 WHERE id = 'pc1'"

for (const [name, timing, mutation] of [
  ['ignored insert', 'BEFORE', `${changeInstallation}; SELECT RAISE(IGNORE)`],
  ['deleted audit row', 'AFTER', 'DELETE FROM policy_preview_audit WHERE rowid = NEW.rowid'],
  ['altered audit row', 'AFTER', `
    UPDATE policy_preview_audit SET target_count = 2 WHERE rowid = NEW.rowid
  `],
  ['extra audit row', 'AFTER', `
    INSERT INTO policy_preview_audit
      (organization_id, actor_hash, recorded_at, module, target_count, observation_requested, observed_count)
    VALUES (NEW.organization_id, NEW.actor_hash, NEW.recorded_at, NEW.module, NEW.target_count, 1, 0)
  `],
  ['write to another table', 'AFTER', changeInstallation],
  ['SQL abort', 'BEFORE', `${changeInstallation}; SELECT RAISE(ABORT, 'fixture audit abort')`],
  ['SQL rollback', 'BEFORE', `${changeInstallation}; SELECT RAISE(ROLLBACK, 'fixture audit rollback')`],
]) {
  test(`policy preview rolls back and can retry after ${name}`, t => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-policy-preview-audit-'))
    const db = join(directory, 'fleet.sqlite')
    const open = () => createRegistry({
      db, devices: [device], members: [admin], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'Seoul' }],
    })
    let registry
    let sql
    t.after(() => {
      sql?.close()
      registry?.close()
      rmSync(directory, { force: true, recursive: true })
    })
    registry = open()
    sql = new DatabaseSync(db)
    const auditRows = () => sql.prepare('SELECT rowid, * FROM policy_preview_audit ORDER BY rowid').all()
    const installation = () => sql.prepare('SELECT * FROM installation WHERE id = ?').get(device.id)
    const body = {
      module: 'terminal', organization: 'allow', group: null, device: null,
      targets: [{ id: device.id, editVersion: registry.detail(admin, device.id).device.editVersion }],
    }
    const preview = registry.previewPolicy(admin, body)
    const before = auditRows()
    const installed = installation()
    assert.equal(before.length, 1)
    assert.ok(installed)

    sql.exec(`
      CREATE TRIGGER fail_policy_preview ${timing} INSERT ON policy_preview_audit
      WHEN NEW.observation_requested = 0 BEGIN ${mutation}; END;
    `)
    assert.throws(() => registry.previewPolicy(admin, body), { status: 503, code: 'unavailable' })
    assert.deepEqual(auditRows(), before)
    assert.deepEqual(installation(), installed)

    sql.exec('DROP TRIGGER fail_policy_preview')
    assert.deepEqual(registry.previewPolicy(admin, body), preview)
    const afterRetry = auditRows()
    assert.equal(afterRetry.length, 2)
    assert.deepEqual(afterRetry.slice(0, 1), before)
    assert.deepEqual(installation(), installed)

    registry.close()
    registry = undefined
    registry = open()
    assert.deepEqual(auditRows(), afterRetry)
    assert.deepEqual(installation(), installed)
  })
}
