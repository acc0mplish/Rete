import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createRegistry } from './registry.mjs';
import { sendReport } from './report-ack.mjs';
import { startServer } from './server.mjs';
import { sendWatchLease } from './watch-transport.mjs';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';
import { reporterBody } from './windows-reporter-process.mjs';

const setupPath = fileURLToPath(new URL('./tests/setup.py', import.meta.url));

async function freePorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

export async function reporterTlsFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-reporter-tls-'));
  const fixtureDir = join(directory, 'fixture');
  const statePath = join(directory, 'reporter.sqlite');
  const states = [];
  let server;
  let registry;
  let url;
  t.after(async () => {
    for (const state of states) state.close();
    try {
      await server?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  execFileSync('python3', [setupPath, fixtureDir], { stdio: 'ignore' });
  const base = JSON.parse(await readFile(join(fixtureDir, 'server.json'), 'utf8'));
  const ui = join(fixtureDir, 'ui');
  await mkdir(ui);
  await writeFile(join(ui, 'index.html'), '');
  const read = name => readFile(join(fixtureDir, name));
  const ca = await read('ca.pem');
  const credentials = {};
  for (const name of ['pc1', 'pc2']) {
    credentials[name] = {
      ca, cert: await read(`${name}.pem`), key: await read(`${name}.key`),
    };
  }
  const admin = base.members.find(member => member.role === 'admin');
  const db = join(fixtureDir, 'fleet.sqlite');

  async function start() {
    await server?.close();
    server = undefined;
    registry = undefined;
    const [browserPort, reportPort] = await freePorts();
    const config = {
      ...base,
      origin: `https://console.localhost:${browserPort}`,
      reportPort,
      db,
      ui,
    };
    server = await startServer(config, {
      createAuth: () => ({ member: () => admin }),
      createRegistry: current => (registry = createRegistry(current)),
    });
    url = new URL(`https://127.0.0.1:${reportPort}/api/management/reports`);
  }

  return {
    credentials,
    get url() { return url; },
    get registry() { return registry; },
    admin,
    start,
    candidate: role => ({ role, instance: randomUUID() }),
    binding(id, scope) {
      const device = base.devices.find(item => item.id === id);
      assert.ok(device);
      return {
        installation: randomUUID(), organizationId: base.organization.id,
        id, generation: device.generation, scope,
      };
    },
    openState() {
      const state = openWindowsReporterState(statePath);
      states.push(state);
      return state;
    },
    watch(id, operationId = randomUUID()) {
      const current = registry.reportWatch(admin, id);
      return registry.reportWatch(admin, id, {
        action: 'start', operationId, revision: current.revision,
      }).watch;
    },
    currentWatch: id => registry.reportWatch(admin, id).watch,
    control(id, action) {
      const { revision } = registry.detail(admin, id).device.reportControl;
      return registry.controlReport(admin, id, { action, revision });
    },
    device: id => registry.detail(admin, id).device,
    history: id => registry.detail(admin, id).device.recentReports
      .map(report => report.sequence).sort((left, right) => left - right),
    results() {
      const connection = new DatabaseSync(statePath, { readOnly: true });
      try {
        return connection.prepare(
          'SELECT operation, sequence FROM windows_reporter_result ORDER BY rowid',
        ).all().map(row => ({ ...row }));
      } finally {
        connection.close();
      }
    },
    async run(state, { binding, revision, candidate, sequence, credentials: client = credentials.pc1 }) {
      return runWindowsReporter({
        ownership: state, binding, revision, candidate, url, tls: client,
        body: reporterBody(binding, sequence), signal: AbortSignal.timeout(10_000),
        persistSequence: () => {},
        lease: sendWatchLease,
        send: sendReport,
      });
    },
  };
}
