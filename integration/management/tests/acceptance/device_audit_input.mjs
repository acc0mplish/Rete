import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { createRegistry } from '../../registry.mjs';
import { makeAuditRecord } from '../../registry/device-audit-fixture.mjs';

export function provisionAuditGroup(config) {
  const registry = createRegistry({ ...config, serviceReaders: [], syntheticDeviceAudits: true });
  try {
    const [admin] = config.members;
    const id = 'pc1';
    const { editVersion } = registry.detail(admin, id).device;
    const result = registry.assign(admin, {
      targets: [{ id, editVersion }], changes: { group: 'Synthetic group' },
    });
    assert.equal(result.updated, 1);
  } finally {
    registry.close();
  }
}

export async function seedDeviceAudit(directory) {
  const [ca, cert, key] = await Promise.all(
    ['ca.pem', 'pc1.pem', 'pc1.key'].map(name => readFile(join(directory, name))),
  );
  const record = makeAuditRecord(undefined, { timestamp: Math.floor(Date.now() / 1000) });
  const payload = JSON.stringify({ id: 'pc1', generation: 1, first: 1, records: [record] });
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
  assert.deepEqual(body, { accepted: 1, duplicate: 0, next: 2, head: record.hash });
  const { timestamp, event, module, reason } = record;
  return { earliest, latest: Date.now(), row: { source: 'device', sequence: 1, timestamp, event, module, reason } };
}
