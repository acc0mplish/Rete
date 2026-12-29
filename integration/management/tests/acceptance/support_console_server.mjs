import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { setDefaultResultOrder } from 'node:dns';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { createRegistry } from '../../registry.mjs';
import { createSyntheticSupportPreview } from '../../registry/support-preview.mjs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server.mjs';
import { checkPorts, loadFixture, waitForProvider } from './software_console_fixture.mjs';

let provider;
let closed;
let server;
let db;
let commands;
let stage = 'fixture validation';
try {
  const [, , configPath, scratch, mode] = process.argv;
  assert.equal(process.argv.length, 5);
  assert(mode === 'enabled' || mode === 'disabled');
  const enabled = mode === 'enabled';
  if (enabled) assert.equal(process.env.RETE_MANAGEMENT_SUPPORT_RUNTIME, 'synthetic');
  const fixture = await loadFixture(configPath, scratch, mode);
  stage = 'port availability';
  await checkPorts();
  stage = 'OIDC startup';
  provider = spawn(process.execPath, [
    fileURLToPath(new URL('../provider/provider.mjs', import.meta.url)), fixture.providerPath,
  ], { stdio: 'ignore' });
  closed = new Promise(resolve => {
    provider.once('error', resolve);
    provider.once('close', resolve);
  });
  await waitForProvider(provider, closed, await readFile(fixture.ca),
    new X509Certificate(await readFile(fixture.providerCert)).raw);
  stage = 'management startup';
  setDefaultResultOrder('ipv4first');
  let store, preview, operator, host;
  if (enabled) {
    // The acceptance admin has one support site. The second site remains in the organization.
    fixture.config.members[0].sites = ['s1'];
    db = new DatabaseSync(':memory:');
    const identity = { organizationId: fixture.config.organization.id, generation: 1 };
    operator = { ...identity, kind: 'operator', id: 'm1', siteIds: new Set(['s1']) };
    host = { ...identity, kind: 'host', id: 'fixture-host' };
    ({ store, preview } = createSyntheticSupportPreview({
      db, ...identity, now: () => 1000,
      sessions: [
        ['fixture-direct', 's1', 'direct'], ['fixture-relay', 's1', 'relay'],
        ['fixture-excluded', 's2', 'direct'],
      ].map(([id, siteId, transport]) => ({
        id, siteId, transport, operatorId: operator.id, hostId: host.id, userId: 'fixture-user',
        grant: { id: 'fixture-grant', expiresAt: 9000, operations: ['assist'] },
      })),
    }));
  }
  server = await startServer(fixture.config, enabled ? {
    createRegistry: (config, dependencies) => createRegistry(config, {
      ...dependencies, resolveSupportPreview: id => id === preview.organizationId ? preview : undefined,
    }),
  } : {});
  let stopId, reply;
  const sessionId = 'fixture-relay';
  commands = createInterface({ input: process.stdin });
  console.log(JSON.stringify({ mode }));
  stage = 'fixture operation';
  const exercise = async () => {
    for await (const command of commands) {
      assert(enabled);
      if (command === 'offline') {
        assert.equal(stopId, undefined);
        assert.equal(store.canReconnect(operator, sessionId), false);
        stopId = store.requestStop(operator, sessionId).id;
        store.markUnreached(operator, sessionId, stopId);
        assert.deepEqual(store.hostActivity(host, sessionId), { input: true, transfer: true });
      } else if (command === 'partial') {
        assert(stopId);
        assert.equal(store.receiveStop(host, sessionId, stopId, 'input').receipt, null);
      } else if (command === 'receipt') {
        assert(stopId);
        reply = store.receiveStop(host, sessionId, stopId);
        assert(reply.receipt);
      } else if (command === 'confirm') {
        assert(reply);
        store.confirmStop(operator, sessionId, reply);
        assert.equal(store.canReconnect(operator, sessionId), false);
      } else {
        throw new Error('Unknown fixture command');
      }
      console.log(JSON.stringify({ command }));
    }
  };
  await Promise.race([exercise(), closed.then(() => { throw new Error('Provider stopped'); })]);
} catch {
  console.error(`PRD-594 fixture failed during ${stage}`);
  process.exitCode = 1;
} finally {
  commands?.close();
  try {
    await server?.close();
  } finally {
    db?.close();
    provider?.kill();
    await closed;
    process.stdin.destroy();
  }
}
