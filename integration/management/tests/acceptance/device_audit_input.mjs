import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { createRegistry } from '../../registry.mjs';
import { makeAuditRecord } from '../../registry/device-audit-fixture.mjs';

export function provisionAuditGroup(config) {
  config.memberTeams = [{ id: 'audit-fixture-team', label: 'Synthetic audit team', memberIds: ['m2'] }];
  const registry = createRegistry({ ...config, serviceReaders: [], syntheticDeviceAudits: true });
  try {
    const [admin] = config.members;
    const id = 'pc1';
    const { editVersion } = registry.detail(admin, id).device;
    const result = registry.assign(admin, {
      targets: [{ id, editVersion }], changes: { group: 'Synthetic group' },
    });
    assert.equal(result.updated, 1);
    const teamId = config.memberTeams[0].id;
    const shared = registry.teamBook(admin, {
      action: 'share', revision: registry.teamBook(admin).revision, id, teamId,
      editVersion: registry.detail(admin, id).device.editVersion,
    });
    const grant = shared.items.find(row => row.id === id && row.teamId === teamId && row.generation === 1);
    assert(grant, 'Synthetic device share missing');
    registry.teamBook(admin, { action: 'revoke', revision: shared.revision, grantId: grant.grantId });
  } finally {
    registry.close();
  }
}

export async function seedDeviceAudit(directory) {
  const [ca, cert, key] = await Promise.all(
    ['ca.pem', 'pc1.pem', 'pc1.key'].map(name => readFile(join(directory, name))),
  );
  const timestamp = Math.floor(Date.now() / 1000);
  const records = [];
  for (const [event, module, summary] of [
    [0, 'terminal', null], [8, 'files.manager', [1, 8192]],
    [8, 'net.port-forward', [2, 4096]], [9, '', null],
  ]) {
    records.push(makeAuditRecord(records.at(-1)?.hash, { timestamp, event, module, summary }));
  }
  const payload = JSON.stringify({ id: 'pc1', generation: 1, first: 1, records });
  const earliest = Date.now();
  const [status, body] = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: 9444, agent: false, ca, cert, key,
      method: 'POST', path: '/api/management/device-audits',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, async res => {
      try {
        resolve([res.statusCode, JSON.parse(Buffer.concat(await Array.fromAsync(res)).toString())]);
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('Audit ingestion timed out')));
    req.end(payload);
  });
  assert.equal(status, 200, 'Synthetic mTLS audit ingestion failed');
  assert.deepEqual(body, { accepted: records.length, duplicate: 0, next: records.length + 1, head: records.at(-1).hash });
  const rows = records.map(({ event, module, reason }, index) =>
    ({ source: 'device', sequence: index + 1, timestamp, event, module, reason }));
  return { earliest, latest: Date.now(), rows };
}
