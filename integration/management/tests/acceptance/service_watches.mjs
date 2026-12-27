import { isDeepStrictEqual } from 'node:util';
import { execFile } from 'node:child_process';
import { Console } from 'node:console';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createRegistry } from '../../registry.mjs';
import { startServer } from '../../server.mjs';

const watchRoute = '/api/service/v1/report-watches';
const inventoryRoute = '/api/service/v1/inventory';
const group = 'synthetic-group';
const hash = value => createHash('sha256').update(value).digest('hex');
const cli = fileURLToPath(new URL('../../watch-cli.mjs', import.meta.url));
const setup = fileURLToPath(new URL('../setup.py', import.meta.url));
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };

let stage = 'fixture setup';
function check(condition) {
  if (!condition) throw new Error('acceptance assertion');
}

function child(executable, args, input = '') {
  return new Promise(resolve => {
    let inputFailed = false;
    const proc = execFile(executable, args, {
      env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
    }, (error, stdout, stderr) => resolve({ ok: !error && !inputFailed, stdout, stderr }));
    proc.stdin.on('error', () => { inputFailed = true; });
    proc.stdin.end(input);
  });
}

function exchange(origin, ca, path, token) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: origin.port, servername: origin.hostname,
      ca, agent: false, path, method: 'GET',
      headers: { Host: origin.host, Authorization: `Bearer ${token}` },
    }, res => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 256 * 1024) req.destroy(new Error('response limit'));
      });
      res.on('error', reject);
      res.on('end', () => resolve([res.statusCode, body]));
    });
    req.setTimeout(5_000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end();
  });
}

function checkAudit(db, table, action, reader, expected) {
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  check(rows.length === expected.length);
  for (const [index, row] of rows.entries()) {
    const [result, count] = expected[index];
    const principal = result === 'denied' ? null : reader;
    check(isDeepStrictEqual({ ...row }, {
      received_at: new Date(row.received_at).toISOString(),
      action, result, returned_count: count,
      service_id: principal?.id ?? null,
      organization_id: principal?.organizationId ?? null,
      site_id: principal?.siteId ?? null,
      group_id: principal?.groupId ?? null,
    }));
  }
}

async function acceptance(root) {
  const fixture = join(root, 'fixture');
  check((await child('python3', [setup, fixture])).ok);
  const config = JSON.parse(await readFile(join(fixture, 'server.json'), 'utf8'));
  await mkdir(config.ui);
  await writeFile(join(config.ui, 'index.html'), '<!doctype html><title>Report watch fixture</title>');
  const ca = await readFile(config.tls.deviceCa);
  const origin = new URL(config.origin);
  const watchToken = randomBytes(32).toString('hex');
  const inventoryToken = randomBytes(32).toString('hex');
  const reader = {
    id: 'watch-fixture', organizationId: config.organization.id, siteId: 's1',
    groupId: hash(JSON.stringify(['s1', group])), permission: 'report-watches:read',
    tokenSha256: hash(watchToken), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const inventory = {
    ...reader, id: 'inventory-fixture', permission: 'inventory:read', tokenSha256: hash(inventoryToken),
  };
  config.serviceReaders = [reader, inventory];
  const secrets = [watchToken, inventoryToken, reader.tokenSha256, inventory.tokenSha256, config.oidc.clientSecret];
  const isClean = output => secrets.every(secret => !output.includes(secret));
  const previousConsole = globalThis.console;
  let logLeak = false;
  globalThis.console = new Console(new Writable({
    write(chunk, encoding, callback) {
      if (!isClean(chunk)) logLeak = true;
      callback();
    },
  }));

  const audit = [];
  async function get(path, token) {
    const [status, raw] = await exchange(origin, ca, path, token);
    check(isClean(raw));
    return [status, JSON.parse(raw)];
  }
  const watch = (params = {}) => get(watchRoute + '?' + new URLSearchParams(params), watchToken);
  function page([status, body], items, total = items.length) {
    check(status === 200 && body && Object.keys(body).sort().join(',') === 'items,nextCursor,total');
    check(body.total === total && isDeepStrictEqual(body.items, items));
    const cursor = body.nextCursor;
    check(total > items.length && items.length === 20
      ? typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 512
      : cursor === null);
    audit.push(['ok', items.length]);
    return cursor;
  }
  async function runCli(...args) {
    const result = await child(process.execPath, [cli, '--origin', origin.origin, '--ca', config.tls.deviceCa, ...args],
      watchToken + '\n');
    check(isClean(result.stdout) && isClean(result.stderr) && result.ok && result.stderr === '');
    return [200, JSON.parse(result.stdout)];
  }

  let server;
  let registry;
  try {
    stage = 'server startup and registry seeding';
    server = await startServer(config, {
      createAuth: async () => ({ member: () => null, handle: async () => false }),
      createRegistry: settings => { registry = createRegistry(settings); return registry; },
    });
    const [primary, other] = config.devices;
    const admin = config.members.find(member => member.role === 'admin');
    function assign(device, label) {
      const { editVersion } = registry.detail(admin, device.id).device;
      check(registry.assign(admin, {
        targets: [{ id: device.id, editVersion }], changes: { group: label },
      }).updated === 1);
    }
    function change(device, action, operationId) {
      const { revision } = registry.reportWatch(admin, device.id);
      const { watch: { canCancel, ...row } } = registry.reportWatch(admin, device.id, {
        revision, action, operationId,
      });
      check(row.operationId === operationId && row.state === (action === 'start' ? 'waiting' : 'cancelled'));
      return { id: device.id, generation: device.generation, ...row };
    }
    assign(primary, group);
    assign(other, group);
    const otherWatch = change(other, 'start', randomUUID());
    const history = [];
    for (let index = 0; index < 21; index++) {
      const operationId = randomUUID();
      const started = change(primary, 'start', operationId);
      history.unshift(index === 20 ? started : change(primary, 'cancel', operationId));
    }
    const latest = history[0];

    stage = 'CLI pagination and HTTPS continuation';
    const cursor = page(await runCli('--device', primary.id), history.slice(0, 20), 21);
    page(await watch({ device: primary.id, cursor }), history.slice(20), 21);

    stage = 'exact operation filter and same-label site isolation';
    page(await runCli('--device', primary.id, '--operation-id', latest.operationId), [latest]);
    page(await watch({ operationId: latest.operationId }), [latest]);
    page(await watch({ device: other.id }), []);
    page(await watch({ operationId: otherWatch.operationId }), []);
    page(await watch({ device: other.id, operationId: latest.operationId }), []);

    stage = 'state change invalidates cursor on the running server';
    const cancelled = change(primary, 'cancel', latest.operationId);
    history[0] = cancelled;
    const expectExpired = ([status, body]) => {
      check(status === 400 && body.code === 'cursor-expired');
      audit.push(['cursor-expired', 0]);
    };
    expectExpired(await watch({ device: primary.id, cursor }));
    page(await watch({ operationId: latest.operationId }), [cancelled]);
    const beforeMove = page(await watch({ device: primary.id }), history.slice(0, 20), 21);

    stage = 'group departure and return permanently exclude old operations';
    assign(primary, 'moved-group');
    expectExpired(await watch({ device: primary.id, cursor: beforeMove }));
    page(await watch({ device: primary.id }), []);
    assign(primary, group);
    page(await watch({ device: primary.id }), []);
    page(await watch({ operationId: latest.operationId }), []);
    const fresh = change(primary, 'start', randomUUID());
    page(await watch({ device: primary.id }), [fresh]);

    stage = 'cross-permission tokens rejected on both endpoints';
    check((await get(watchRoute, inventoryToken))[0] === 401);
    audit.push(['denied', 0]);
    check((await get(inventoryRoute, watchToken))[0] === 401);
    const [inventoryStatus, inventoryPage] = await get(inventoryRoute, inventoryToken);
    check(inventoryStatus === 200 && inventoryPage.total === 1 &&
      inventoryPage.items.length === 1 && inventoryPage.items[0].id === primary.id);

    stage = 'audit attribution, counts and secret checks';
    await server.close();
    server = undefined;
    const db = new DatabaseSync(config.db, { readOnly: true });
    try {
      checkAudit(db, 'service_watch_audit', reader.permission, reader, audit);
      checkAudit(db, 'service_inventory_audit', inventory.permission, inventory, [['denied', 0], ['ok', 1]]);
    } finally {
      db.close();
    }
    check(isClean(await readFile(config.db)) && !logLeak);
  } finally {
    try {
      await server?.close();
    } finally {
      globalThis.console = previousConsole;
    }
  }
}

try {
  const root = await mkdtemp(join(tmpdir(), 'rete-service-watches-'));
  try {
    await acceptance(root);
  } finally {
    try {
      await rm(root, { recursive: true, force: true });
    } catch {
      stage = 'temporary directory cleanup';
      throw new Error('cleanup failed');
    }
  }
  console.log('PASS service watches acceptance');
} catch {
  console.error(`FAIL service watches acceptance: ${stage}`);
  process.exitCode = 1;
}
