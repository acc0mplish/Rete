import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { makeAuditRecord } from './registry/device-audit-fixture.mjs';
import { installationIngress } from './tests/installation-ingress-fixture.mjs';

const forbidden = [403, { code: 'forbidden' }];
const accepted = [200, { accepted: true }];
const idle = [200, { state: 'idle' }];
const first = makeAuditRecord();
const second = makeAuditRecord(first.hash, { timestamp: first.timestamp + 1 });
const tables = [
  ['installation', 'id'], ['report_history', 'binding, sequence'],
  ['report_watch', 'ordinal'], ['report_watch_audit', 'ordinal'],
  ['report_lease', 'operation_id, attempt'], ['report_lease_audit', 'ordinal'],
  ['device_audit_records', 'organization, id, generation, sequence'],
  ['device_audit_tips', 'organization, id, generation'],
];

function requests({ id, generation }, sequence, auditSequence = 1, record = first) {
  const binding = { id, generation };
  return {
    'report-readiness': { ...binding, localSequence: sequence - 1 || null },
    'report-lease': { ...binding, action: 'claim', requestId: randomUUID(), sequence },
    'device-audits': { ...binding, first: auditSequence, records: [record] },
    reports: { ...binding, sequence, os: 'linux', version: '1.0.0' },
  };
}

const send = (f, certificate, route, body) => f.exchange(route, { certificate, body });
const snapshot = f => f.inspect(db => tables.map(([table, order]) =>
  db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()));

async function deny(f, certificate, bodies, socket) {
  const before = snapshot(f);
  for (const [route, body] of Object.entries(bodies)) {
    const result = await send(f, certificate, route, body);
    if (socket && route === 'report-readiness') assert.equal(result.socket, socket, 'reuse established TLS socket');
    assert.deepEqual(result.response, forbidden, route);
    assert.deepEqual(snapshot(f), before, `${route} changed stored data`);
  }
}

async function allow(f, certificate, bodies, { hasReport = false, operationId } = {}) {
  const readiness = await send(f, certificate, 'report-readiness', bodies['report-readiness']);
  assert.deepEqual(readiness.response, [200, {
    state: hasReport ? 'current' : 'initial', hasReport, collectionOutage: false,
  }]);
  const claim = bodies['report-lease'];
  const lease = await send(f, certificate, 'report-lease', claim);
  if (operationId) {
    const [status, body] = lease.response;
    assert.equal(status, 200);
    assert.equal(body.state, 'leased');
    assert.equal(body.operationId, operationId);
    assert.equal(body.attempt, 1);
    const start = await send(f, certificate, 'report-lease', {
      ...claim, action: 'start', operationId, attempt: body.attempt,
    });
    assert.deepEqual(start.response, [200, { ...body, state: 'started' }]);
  } else {
    assert.deepEqual(lease.response, idle);
  }
  const audit = bodies['device-audits'];
  assert.deepEqual((await send(f, certificate, 'device-audits', audit)).response,
    [200, { accepted: 1, duplicate: 0, next: audit.first + 1, head: audit.records[0].hash }]);
  const report = await send(f, certificate, 'reports', bodies.reports);
  assert.deepEqual(report.response, accepted);
  return report.socket;
}

async function detail(f, pc) {
  const { response: [status, session] } = await f.exchange('me');
  assert.equal(status, 200);
  const { response: [detailStatus, detail] } = await f.exchange(`clients/${pc.id}`, {
    headers: { 'X-Rete-Scope-Revision': session.scopeRevision },
  });
  assert.equal(detailStatus, 200);
  assert.equal(detail.device.id, pc.id);
  return detail;
}

test('live lifecycle transitions deny all report ingress and preserve pending work until confirmed present', async t => {
  const f = await installationIngress(t);
  await f.start();
  const pc = f.original;
  const socket = await allow(f, 'original', requests(pc, 1, 1, first));
  const { operationId } = f.watch(pc);
  const pending = requests(pc, 2, 2, second);
  const before = await detail(f, pc);

  for (const [action, state] of [
    ['pause', 'paused'], ['mark-lost', 'lost'], ['request-physical-check', 'awaiting-physical-check'],
  ]) {
    assert.equal(f.lifecycle(pc, action).state, state);
    await deny(f, 'original', pending, state === 'paused' ? socket : undefined);
  }
  const after = await detail(f, pc);
  assert.deepEqual(after.device.reportControl, before.device.reportControl);
  await allow(f, 'unrelated', requests(f.unrelated, 1));

  await f.start();
  await deny(f, 'original', pending);
  assert.equal(f.lifecycle(pc, 'confirm-present', 'physical-presence').state, 'installed');
  await allow(f, 'original', pending, { hasReport: true, operationId });
  assert.deepEqual(f.lifecycle(pc).events.map(event => event.state),
    ['installed', 'awaiting-physical-check', 'lost', 'paused']);
});

test('terminal states and retirement deny ingress while re-enrollment requires the replacement certificate', async t => {
  const f = await installationIngress(t);
  await f.start();
  const pc = f.original;
  await allow(f, 'original', requests(pc, 1, 1, first));
  const pending = requests(pc, 2, 2, second);
  for (const [action, state, kind] of [
    ['pause', 'paused'], ['request-physical-check', 'awaiting-physical-check'],
    ['record-disposal', 'disposed', 'disposal-attestation'], ['unmanage', 'unmanaged'],
    ['record-removal', 'removed', 'removal-attestation'], ['retire', 'retired'],
  ]) {
    assert.equal(f.lifecycle(pc, action, kind).state, state);
    await deny(f, 'original', pending);
  }

  await f.start();
  await deny(f, 'original', pending);
  await f.start([]);
  await deny(f, 'original', pending);

  await f.start([f.replacement]);
  assert.equal(f.lifecycle(f.replacement).enrollment.status, 're-enrolled');
  const next = requests(f.replacement, 1);
  await deny(f, 'original', pending);
  await deny(f, 'original', next);
  await allow(f, 'replacement', next);
  const retained = f.inspect(db => db.prepare(`
    SELECT generation, revision, state FROM installation_lifecycle_event
    WHERE id = ? ORDER BY generation, revision
  `).all(pc.id));
  assert.deepEqual(retained.map(row => [row.generation, row.revision, row.state]), [
    [1, 1, 'paused'], [1, 2, 'awaiting-physical-check'], [1, 3, 'disposed'],
    [1, 4, 'unmanaged'], [1, 5, 'removed'], [1, 6, 'retired'],
  ]);
});

test('damaged historical proof denies ingress even with an installed journal head', async t => {
  const f = await installationIngress(t);
  await f.start();
  const pc = f.original;
  f.lifecycle(pc, 'pause');
  f.lifecycle(pc, 'request-physical-check');
  f.lifecycle(pc, 'confirm-present', 'physical-presence');
  assert.equal(f.lifecycle(pc).state, 'installed');
  await allow(f, 'original', requests(pc, 1, 1, first));

  f.inspect(db => {
    db.exec('DROP TRIGGER installation_lifecycle_no_update');
    const update = db.prepare(`
      UPDATE installation_lifecycle_event SET proof_reference = ?
      WHERE id = ? AND generation = ? AND revision = 1
    `).run('z'.repeat(36), pc.id, pc.generation);
    assert.equal(update.changes, 1);
  });

  const pending = requests(pc, 2, 2, second);
  await deny(f, 'original', pending);
  await f.start();
  await deny(f, 'original', pending);
  await allow(f, 'unrelated', requests(f.unrelated, 1));
});
