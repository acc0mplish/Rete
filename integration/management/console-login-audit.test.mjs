import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

test('console login audit scopes actors and rolls back writes outside the audit row', t => {
  const now = Date.UTC(2026, 0, 1)
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-login-audit-'))
  const path = join(directory, 'fleet.sqlite')
  const admin = {
    id: 'admin', issuer: 'https://localhost:9445', subject: 'first-admin', role: 'admin', sites: ['s1'],
  }
  const viewer = { ...admin, id: 'viewer', subject: 'read-only-viewer', role: 'viewer' }
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { force: true, recursive: true })
  })
  registry = createRegistry({
    db: path, devices: [], members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }],
  })
  db = new DatabaseSync(path)
  const audit = db.prepare('SELECT * FROM console_login_audit ORDER BY rowid')
  const rows = () => audit.all().map(row => ({ ...row }))
  const expected = (actor, action, count, time) => ({
    organization_id: 'org', actor_hash: actorHash(actor), action,
    recorded_at: new Date(time).toISOString(), other_count: count,
  })

  registry.auditConsoleLogin(admin, 'read', 0)
  const first = expected(admin, 'read', 0, now)
  for (const [actor, error] of [
    [null, { status: 401, code: 'unauthenticated' }],
    [{ ...viewer, id: 'unknown' }, { status: 403, code: 'no-membership' }],
    [{ ...viewer, issuer: 'https://elsewhere.invalid' }, { status: 403, code: 'no-membership' }],
    [{ ...viewer, subject: admin.subject }, { status: 403, code: 'no-membership' }],
  ]) {
    assert.throws(() => registry.auditConsoleLogin(actor, 'read', 1), error)
  }
  assert.deepEqual(rows(), [first])

  db.exec(`
    CREATE TABLE audit_side_effect (value INTEGER NOT NULL);
    CREATE TRIGGER console_login_side_effect AFTER INSERT ON console_login_audit
    BEGIN
      INSERT INTO audit_side_effect VALUES (NEW.other_count);
    END;
  `)
  t.mock.timers.tick(1_000)
  assert.throws(() => registry.auditConsoleLogin(viewer, 'revoke', 2),
    { status: 503, code: 'unavailable' })
  assert.deepEqual(rows(), [first])
  assert.deepEqual(db.prepare('SELECT * FROM audit_side_effect').all(), [])

  db.exec('DROP TRIGGER console_login_side_effect')
  t.mock.timers.tick(1_000)
  registry.auditConsoleLogin(viewer, 'revoke', 2)
  assert.deepEqual(rows(), [first, expected(viewer, 'revoke', 2, now + 2_000)])
})
