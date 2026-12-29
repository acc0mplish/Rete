import assert from 'node:assert/strict';
import test from 'node:test';
import { auditHttpFixture, otherPc, pc, rival } from './audit-operator-test-helpers.mjs';
import { makeAuditRecord } from './registry/device-audit-fixture.mjs';
import { viewer } from './tests/relay-alerts-fixture.mjs';

const mePath = '/api/management/me';
const previewPath = '/api/management/audit-preview';
const exportPath = '/api/management/audit-export';
const query = { id: pc.id, generation: pc.generation, from: 0, until: 1 };

const error = (status, code) => ({ status, body: { code }, cache: 'no-store' });
const forbidden = error(403, 'forbidden');
const invalid = error(400, 'invalid-query');
const stale = error(409, 'stale-session');

test('file config cannot expose synthetic audit commands', async t => {
  const { send } = await auditHttpFixture(t);
  const me = await send(mePath, { method: 'GET' });
  assert.equal(me.status, 200);
  assert.equal(me.cache, 'no-store');
  assert.equal(Object.hasOwn(me.body, 'deviceAuditExportSupported'), false);
  for (const path of [previewPath, exportPath]) {
    assert.deepEqual(await send(path, { account: null }), error(404, 'not-found'));
  }
});

test('audit commands require current admin, login, scope, exact origin and strict JSON', async t => {
  const f = await auditHttpFixture(t, true);
  const { send, origin } = f;
  const admin = await send(mePath, { method: 'GET' });
  assert.equal(admin.status, 200);
  assert.equal(admin.body.deviceAuditExportSupported, true);
  const readOnly = await send(mePath, { method: 'GET', account: viewer.id });
  assert.equal(readOnly.status, 200);
  assert.equal(Object.hasOwn(readOnly.body, 'deviceAuditExportSupported'), false);
  assert.deepEqual(await send(previewPath, { account: viewer.id, body: query }), forbidden);
  assert.deepEqual(await send(previewPath, { account: null, body: query }), error(401, 'unauthenticated'));
  assert.deepEqual(await send(previewPath, { body: { ...query, id: otherPc.id } }), forbidden);
  assert.deepEqual(await send(previewPath, { body: { ...query, id: 'unknown' } }), forbidden);
  assert.deepEqual(await send(previewPath, { body: { ...query, generation: pc.generation + 1 } }), forbidden);
  assert.deepEqual(await send(previewPath, { body: query, omit: ['X-Rete-Scope-Revision'] }), forbidden);
  assert.deepEqual(await send(previewPath, { body: query, fields: {
    'X-Rete-Scope-Revision': [admin.body.scopeRevision, admin.body.scopeRevision],
  } }), forbidden);
  for (const value of ['https://wrong.invalid', [origin, origin]]) {
    assert.deepEqual(await send(previewPath, { body: query, fields: { Origin: value } }), forbidden);
  }
  for (const value of ['text/plain', ['application/json', 'application/json']]) {
    assert.deepEqual(await send(previewPath, { body: query, fields: { 'Content-Type': value } }), invalid);
  }
  for (const body of [null, [], { ...query, generation: '1' }, { ...query, teamId: 'x' },
    String.raw`{"id":"pc-1","\u0069d":"pc-1","generation":1,"from":0,"until":1}`]) {
    assert.deepEqual(await send(previewPath, { body }), invalid);
  }
  assert.deepEqual(await send(previewPath + '?', { body: query }), invalid);
  assert.deepEqual(await send(exportPath, { body: { previewId: 'bad' } }), invalid);
  f.onRevision = () => {
    f.onRevision = undefined;
    f.rotate();
  };
  assert.deepEqual(await send(previewPath, { body: query }), stale);
});

test('audit preview and export project only device rows and enforce one login and one use', async t => {
  const { registry, send, rotate } = await auditHttpFixture(t, true);
  const from = Date.now();
  const record = makeAuditRecord();
  registry.deviceAudit(pc.fingerprint, { id: pc.id, generation: pc.generation, first: 1, records: [record] });
  const body = { ...query, from, until: Date.now() + 1 };
  const preview = await send(previewPath, { body });
  assert.equal(preview.status, 200);
  assert.equal(preview.cache, 'no-store');
  assert.deepEqual(Object.keys(preview.body).sort(), ['previewId', 'rows']);
  const { previewId, rows } = preview.body;
  assert.match(previewId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    source: 'device', sequence: 1, receivedAt: rows[0].receivedAt,
    timestamp: record.timestamp, event: record.event, module: record.module, reason: record.reason,
  });
  const command = { body: { previewId } };
  assert.deepEqual(await send(exportPath, { ...command, account: viewer.id }), forbidden);
  assert.deepEqual(await send(exportPath, { ...command, account: rival.id }), forbidden);
  assert.deepEqual(await send(exportPath, command), { status: 200, body: { version: 1, rows }, cache: 'no-store' });
  assert.deepEqual(await send(exportPath, command), forbidden);

  const next = await send(previewPath, { body });
  assert.equal(next.status, 200);
  rotate();
  assert.deepEqual(await send(exportPath, { body: { previewId: next.body.previewId } }), forbidden);
});
