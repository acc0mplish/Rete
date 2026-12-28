import { execFile } from 'node:child_process';
import { Console } from 'node:console';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../server.mjs';

const route = '/api/service/v1/inventory';
const group = 'synthetic-group';
const hash = value => createHash('sha256').update(value).digest('hex');
const ids = Array.from({ length: 21 }, (_, index) => `inventory-${String(index).padStart(2, '0')}`);
const cli = fileURLToPath(new URL('../../inventory-cli.mjs', import.meta.url));
const setup = fileURLToPath(new URL('../setup.py', import.meta.url));
// Pass only the environment required to locate local executables.
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };

let stage = 'fixture setup';
function requireCheck(condition) {
  if (!condition) throw new Error('acceptance assertion');
}

function child(executable, args, input) {
  return new Promise(resolve => {
    let inputFailed = false;
    const proc = execFile(executable, args, {
      env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024,
    }, (error, stdout, stderr) => {
      resolve({ ok: !error && !inputFailed, code: error?.code ?? 0, stdout, stderr });
    });
    proc.stdin.on('error', () => { inputFailed = true; });
    proc.stdin.end(input);
  });
}

function getPage(status, body, expectedIds, total, more) {
  requireCheck(status === 200 && body && typeof body === 'object');
  requireCheck(Object.keys(body).sort().join(',') === 'items,nextCursor,total');
  requireCheck(body.total === total && Array.isArray(body.items));
  requireCheck(JSON.stringify(body.items.map(item => item.id)) === JSON.stringify(expectedIds));
  requireCheck(more ? typeof body.nextCursor === 'string' && body.nextCursor.length > 0 &&
    body.nextCursor.length <= 512 : body.nextCursor === null);
  for (const row of body.items) {
    requireCheck(Object.keys(row).sort().join(',') ===
      'generation,id,lastReportAt,os,reportSuspended,target,version,versionState');
    requireCheck(row.generation === 1 && row.os === 'unknown' && row.version === null &&
      row.lastReportAt === null && row.reportSuspended === false && row.target === null &&
      row.versionState === 'unknown');
  }
  return body.nextCursor;
}

async function acceptance(root) {
  const fixture = join(root, 'fixture');
  requireCheck((await child('python3', [setup, fixture], '')).ok);
  const config = JSON.parse(await readFile(join(fixture, 'server.json'), 'utf8'));
  await mkdir(config.ui);
  await writeFile(join(config.ui, 'index.html'), '<!doctype html><title>Inventory fixture</title>');
  const ca = await readFile(config.tls.deviceCa);
  const original = randomBytes(32).toString('hex');
  const replacement = randomBytes(32).toString('hex');
  const secrets = [original, replacement, hash(original), hash(replacement), config.oidc.clientSecret];
  const inspect = output => requireCheck(secrets.every(secret => !output.includes(secret)));
  const reader = {
    id: 'inventory-fixture', organizationId: config.organization.id, siteId: 's1',
    groupId: hash(JSON.stringify(['s1', group])), permission: 'inventory:read',
    tokenSha256: hash(original), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };

  config.devices.push(...ids.map(id => ({
    id, name: `private-${id}`, site: 's1', generation: 1, fingerprint: hash(id),
  })));
  config.serviceReaders = [reader];

  const previousConsole = globalThis.console;
  let logLeak = false;
  const log = new Writable({
    write(chunk, encoding, callback) {
      if (secrets.some(secret => chunk.includes(secret))) logLeak = true;
      callback();
    },
  });
  globalThis.console = new Console(log);
  let server;
  const boot = () => startServer(config, {
    createAuth: async () => ({ member: () => null, handle: async () => false }),
  });
  async function restart(serviceReaders) {
    await server.close();
    config.serviceReaders = serviceReaders;
    server = await boot();
  }

  const origin = new URL(config.origin);
  async function exchange(token, query = '', method = 'GET') {
    const [status, raw] = await new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: origin.port, servername: origin.hostname,
        ca, agent: false, path: route + query, method,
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
    inspect(raw);
    return [status, raw ? JSON.parse(raw) : null];
  }

  function expectError([status, body], expected, code) {
    requireCheck(status === expected && (code === undefined || body?.code === code));
  }

  function assign(deviceIds, label) {
    const db = new DatabaseSync(config.db);
    try {
      const update = db.prepare('UPDATE assignment SET "group" = ?, version = version + 1 WHERE id = ?');
      for (const id of deviceIds) requireCheck(update.run(label, id).changes === 1);
    } finally {
      db.close();
    }
  }

  try {
    stage = 'server startup and assignment fixtures';
    server = await boot();
    assign([...ids, 'pc2'], group); // pc2 shares the label across sites. pc1 has no group.

    stage = 'CLI first page';
    async function runCli(...flags) {
      const result = await child(process.execPath,
        [cli, '--origin', origin.origin, '--ca', config.tls.deviceCa, ...flags], `${original}\n`);
      inspect(result.stdout);
      inspect(result.stderr);
      return result;
    }
    async function cliPage(flags, expectedIds, total, more) {
      const result = await runCli(...flags);
      requireCheck(result.ok && result.stderr === '');
      return getPage(200, JSON.parse(result.stdout), expectedIds, total, more);
    }
    const cursor = await cliPage([], ids.slice(0, 20), 21, true);
    stage = 'HTTPS continuation';
    const query = '?cursor=' + encodeURIComponent(cursor);
    getPage(...await exchange(original, query), ids.slice(20), 21, false);

    stage = 'CLI report status pagination and empty results';
    const never = ['--report-status', 'never'];
    const filteredCursor = await cliPage(never, ids.slice(0, 20), 21, true);
    await cliPage([...never, '--cursor', filteredCursor], ids.slice(20), 21, false);
    await cliPage(['--report-status', 'reported'], [], 0, false);

    stage = 'CLI report status cursor scope';
    for (const flags of [
      ['--cursor', filteredCursor, '--report-status', 'reported'],
      ['--cursor', filteredCursor],
      ['--cursor', cursor, ...never],
    ]) {
      const result = await runCli(...flags);
      requireCheck(result.code === 1 && result.stdout === '' &&
        result.stderr === 'inventory-request-failed\n');
    }

    stage = 'scope and method boundaries';
    for (const id of ['pc1', 'pc2']) {
      getPage(...await exchange(original, '?device=' + id), [], 0, false);
    }
    getPage(...await exchange(original, '?device=' + ids[0]), [ids[0]], 1, false);
    expectError(await exchange(original, '?device='), 400, 'invalid-query');
    expectError(await exchange(original, '', 'POST'), 404);

    stage = 'group movement invalidates cursor';
    assign([ids[20]], 'moved-group');
    expectError(await exchange(original, query), 400, 'cursor-expired');
    getPage(...await exchange(original, '?device=' + ids[20]), [], 0, false);
    assign([ids[20]], group);
    const beforeRestart = getPage(...await exchange(original), ids.slice(0, 20), 21, true);

    stage = 'key replacement, expiry and revocation';
    const rotated = { ...reader, tokenSha256: hash(replacement) };
    await restart([rotated]);
    expectError(await exchange(original), 401);
    expectError(await exchange(replacement, '?cursor=' + encodeURIComponent(beforeRestart)), 400, 'cursor-expired');
    getPage(...await exchange(replacement), ids.slice(0, 20), 21, true);
    await restart([{ ...rotated, expiresAt: new Date(Date.now() - 1_000).toISOString() }]);
    expectError(await exchange(replacement), 401);
    await restart([]);
    expectError(await exchange(replacement), 404);

    stage = 'audit contents and secret checks';
    const db = new DatabaseSync(config.db, { readOnly: true });
    try {
      const rows = db.prepare('SELECT * FROM service_inventory_audit ORDER BY rowid').all();
      const expected = [
        ['ok', 20], ['ok', 1],
        ['ok', 20], ['ok', 1], ['ok', 0],
        ['cursor-expired', 0], ['cursor-expired', 0], ['cursor-expired', 0],
        ['ok', 0], ['ok', 0], ['ok', 1],
        ['invalid-query', 0], ['cursor-expired', 0], ['ok', 0], ['ok', 20],
        ['denied', 0, true], ['cursor-expired', 0], ['ok', 20], ['denied', 0],
      ];
      requireCheck(rows.length === expected.length);
      for (const [index, row] of rows.entries()) {
        const [result, count, anonymous] = expected[index];
        requireCheck(Object.keys(row).sort().join(',') ===
          'action,group_id,organization_id,received_at,result,returned_count,service_id,site_id');
        requireCheck(new Date(row.received_at).toISOString() === row.received_at &&
          row.action === 'inventory:read' && row.result === result && row.returned_count === count);
        requireCheck(row.service_id === (anonymous ? null : reader.id) &&
          row.organization_id === (anonymous ? null : reader.organizationId) &&
          row.site_id === (anonymous ? null : reader.siteId) &&
          row.group_id === (anonymous ? null : reader.groupId));
      }
      inspect(JSON.stringify(rows));
    } finally {
      db.close();
    }
    await server.close();
    server = undefined;
    inspect(await readFile(config.db));
    requireCheck(!logLeak);
  } finally {
    try {
      await server?.close();
    } finally {
      globalThis.console = previousConsole;
    }
  }
}

let root;
try {
  root = await mkdtemp(join(tmpdir(), 'rete-inventory-'));
  await acceptance(root);
  stage = 'temporary directory cleanup';
  await rm(root, { recursive: true, force: true });
  root = undefined;
  console.log('PASS service inventory acceptance');
} catch {
  console.error(`FAIL service inventory acceptance: ${stage}`);
  process.exitCode = 1;
} finally {
  if (root) {
    try {
      await rm(root, { recursive: true, force: true });
    } catch {
      console.error('FAIL service inventory acceptance: temporary directory cleanup');
      process.exitCode = 1;
    }
  }
}
