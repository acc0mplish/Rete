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
import { runDurableWindowsReporter } from './report.mjs';
import { startServer } from './server.mjs';
import { openWindowsReporterState } from './windows-reporter.mjs';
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
  const states = new Set();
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
      states.add(state);
      return state;
    },
    closeState(state) {
      state.close();
      states.delete(state);
    },
    stateSql(action, readOnly = true) {
      const connection = new DatabaseSync(statePath, { readOnly });
      try { return action(connection); } finally { connection.close(); }
    },
    watch(id, operationId = randomUUID()) {
      const current = registry.reportWatch(admin, id);
      return registry.reportWatch(admin, id, {
        action: 'start', operationId, revision: current.revision,
      }).watch;
    },
    cancelWatch(id, operationId) {
      const { revision } = registry.reportWatch(admin, id);
      const result = registry.reportWatch(admin, id, { action: 'cancel', operationId, revision });
      assert.equal(result.watch.state, 'cancelled');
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
      return this.stateSql(connection => connection.prepare(
        'SELECT operation, sequence FROM windows_reporter_result ORDER BY rowid',
      ).all().map(row => ({ ...row })));
    },
    sequence() {
      return this.stateSql(connection => connection.prepare(
        'SELECT sequence FROM windows_reporter_sequence',
      ).get()?.sequence ?? 0);
    },
    async run(state, { binding, revision, candidate, sequence, lease, credentials: client = credentials.pc1 }) {
      return runDurableWindowsReporter({
        ownership: state, binding, revision, candidate, url, tls: client,
        body: reporterBody(binding, sequence), signal: AbortSignal.timeout(10_000), lease,
      });
    },
  };
}
