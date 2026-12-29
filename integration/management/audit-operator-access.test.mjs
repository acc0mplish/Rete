import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { assignGroup, auditConfig, otherPc, pc, rival } from './audit-operator-test-helpers.mjs';
import { createRegistry } from './registry.mjs';
import { makeAuditRecord } from './registry/device-audit-fixture.mjs';
import { admin, start, viewer } from './tests/relay-alerts-fixture.mjs';

const login = '1'.repeat(32);
const forbidden = { status: 403, code: 'forbidden' };
const query = { id: pc.id, generation: pc.generation, from: start, until: start + 1 };

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const dir = mkdtempSync(join(tmpdir(), 'rete-audit-access-'));
  const filename = join(dir, 'fleet.sqlite');
  const registry = createRegistry({ ...auditConfig, db: filename, syntheticDeviceAudits: true });
  const db = new DatabaseSync(filename);
  t.after(() => {
    db.close();
    registry.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assignGroup(registry, pc, 'Synthetic group');
  const append = (first, previous) => registry.deviceAudit(pc.fingerprint, {
    id: pc.id, generation: pc.generation, first, records: [makeAuditRecord(previous)],
  });
  const tip = append(1);
  const audit = registry.auditQueries;
  return {
    registry, db, tip, append, audit,
    preview: () => audit.preview(admin, login, query),
    export: previewId => audit.export(admin, login, previewId),
    receipts: () => db.prepare('SELECT * FROM audit_export_receipts ORDER BY rowid').all(),
  };
}

test('registry checks current identity and assignment before reading audit records', t => {
  const f = fixture(t);
  assert.throws(() => f.audit.preview(viewer, login, query), forbidden);
  assert.throws(() => f.audit.preview({ ...admin, subject: rival.subject }, login, query),
    { status: 403, code: 'no-membership' });
  assert.throws(() => f.audit.preview(admin, login, { ...query, id: otherPc.id }), { status: 403, code: 'denied' });
  const { previewId, rows } = f.preview();
  assert.throws(() => f.audit.export(rival, login, previewId), forbidden);
  assert.throws(() => f.audit.export(admin, '2'.repeat(32), previewId), forbidden);
  assert.deepEqual(f.receipts(), []);
  assert.deepEqual(f.export(previewId), { version: 1, rows });
  assert.throws(() => f.export(previewId), forbidden);
  const [receipt] = f.receipts();
  assert.equal(receipt.issuer, admin.issuer);
  assert.equal(receipt.subject, admin.subject);
  assert.equal(receipt.outcome, 'exported');
  assert.equal(receipt.row_count, 1);
  assert.equal(JSON.parse(receipt.scope).group, f.registry.detail(admin, pc.id).device.group.id);
});

test('assignment version, source history, expiry and receipt failure invalidate previews', t => {
  const f = fixture(t);
  const original = f.preview();
  assignGroup(f.registry, pc, 'Changed group');
  assignGroup(f.registry, pc, 'Synthetic group');
  assert.throws(() => f.export(original.previewId), forbidden);

  const prior = f.preview();
  f.append(2, f.tip.head);
  assert.throws(() => f.export(prior.previewId), forbidden);
  const expired = f.preview();
  t.mock.timers.setTime(start + 300_000);
  assert.throws(() => f.export(expired.previewId), forbidden);

  const failing = f.preview();
  f.db.exec(`
    CREATE TRIGGER ignore_export BEFORE INSERT ON audit_export_receipts
    WHEN NEW.outcome = 'exported' BEGIN SELECT RAISE(IGNORE); END;
  `);
  assert.throws(() => f.export(failing.previewId), { status: 503, code: 'unavailable' });
  f.db.exec('DROP TRIGGER ignore_export');
  assert.throws(() => f.export(failing.previewId), forbidden);
  assert.deepEqual(f.receipts().map(row => [row.outcome, row.scope, row.row_count]), [
    ['denied', null, 0], ['denied', null, 0], ['denied', null, 0], ['unavailable', null, 0],
  ]);
});

test('preview capacity is shared across accounts without evicting live handles', t => {
  const f = fixture(t);
  const first = f.preview();
  for (let index = 1; index < 256; index++) f.preview();
  assert.throws(() => f.audit.preview(rival, login, query), { status: 503, code: 'unavailable' });
  assert.deepEqual(f.export(first.previewId), { version: 1, rows: first.rows });
  assert.equal(f.audit.preview(rival, login, query).rows.length, 1);
});
