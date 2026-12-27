import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { rootCertificates } from 'node:tls';
import { parseArgs, runReadiness } from './report.mjs';
import { sendReadiness } from './report-readiness.mjs';

const endpoint = 'https://127.0.0.1:8443/api/management/reports';
const result = { state: 'initial', hasReport: false, collectionOutage: false };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-readiness-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'cert.pem');
  await writeFile(cert, rootCertificates[0], { mode: 0o600 });
  const config = { endpoint, id: 'pc1', generation: 2, ca: cert, cert, key: cert, state: join(dir, 'state.json') };
  const fingerprint = new X509Certificate(rootCertificates[0]).fingerprint256.replaceAll(':', '').toLowerCase();
  const state = { id: config.id, generation: config.generation, fingerprint, sequence: 9 };
  return { dir, config, state };
}

test('--check is standalone and existing argument results retain their shape', () => {
  assert.deepEqual(parseArgs(['config', '--check']), { config: 'config', once: false, init: false, check: true });
  assert.deepEqual(parseArgs(['config', '--once']), { config: 'config', once: true, init: false });
  assert.deepEqual(parseArgs(['config']), { config: 'config', once: false, init: false });
  for (const flag of ['--once', '--init', '--foreground', '--check', 'extra']) {
    assert.throws(() => parseArgs(['config', '--check', flag]), /Usage/);
  }
});

test('readiness reads bound state without creating a lock or running feature probes', async (t) => {
  const { dir, config, state } = await fixture(t);
  config.preflightProbe = null;
  config.frontendManifest = join(dir, 'missing-manifest');
  async function check(localSequence) {
    let calls = 0;
    const reply = await runReadiness(config, { send: async (url, tls, body) => {
      calls++;
      assert.equal(url.href, endpoint);
      assert.equal(tls.cert.toString(), rootCertificates[0]);
      assert.deepEqual(body, { id: config.id, generation: config.generation, localSequence });
      return result;
    } });
    assert.equal(calls, 1);
    assert.deepEqual(reply, result);
  }
  await check(null);
  assert.deepEqual(await readdir(dir), ['cert.pem']);
  const contents = JSON.stringify(state);
  await writeFile(config.state, contents, { mode: 0o600 });
  await check(9);
  assert.equal(await readFile(config.state, 'utf8'), contents);
  assert.deepEqual((await readdir(dir)).sort(), ['cert.pem', 'state.json']);
});

test('invalid endpoint, unsafe paths and stale or malformed state fail before transport', async (t) => {
  const { dir, config, state } = await fixture(t);
  let calls = 0;
  const options = { send: () => { calls++; } };
  for (const endpoint of ['http://127.0.0.1:8443/api/management/reports',
    'https://localhost:8443/api/management/reports', config.endpoint + '?x=1']) {
    await assert.rejects(runReadiness({ ...config, endpoint }, options));
  }
  await assert.rejects(runReadiness({ ...config, state: join(dir, 'missing', 'state.json') }, options));
  const unsafe = join(dir, 'unsafe');
  await mkdir(unsafe);
  if (process.getuid) {
    await chmod(unsafe, 0o777);
    await assert.rejects(runReadiness({ ...config, state: join(unsafe, 'state.json') }, options));
  }
  for (const invalid of ['{', JSON.stringify({ ...state, generation: 1 }),
    JSON.stringify({ ...state, fingerprint: 'other' }), JSON.stringify({ ...state, id: 'other' }),
    JSON.stringify({ ...state, sequence: Number.MAX_SAFE_INTEGER })]) {
    await writeFile(config.state, invalid, { mode: 0o600 });
    await assert.rejects(runReadiness(config, options));
  }
  if (process.getuid) {
    await chmod(config.state, 0o644);
    await assert.rejects(runReadiness(config, options));
  }
  assert.equal(calls, 0);
});

for (const kind of ['valid', 'dangling']) {
  test(`--check rejects a ${kind} state symlink before transport`, async (t) => {
    const { dir, config, state } = await fixture(t);
    const target = join(dir, 'target.json');
    if (kind === 'valid') await writeFile(target, JSON.stringify(state), { mode: 0o600 });
    try {
      await symlink(target, config.state, 'file');
    } catch (error) {
      if (['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) {
        return t.skip(`Cannot create file symlink (${error.code})`);
      }
      throw error;
    }
    let calls = 0;
    await assert.rejects(runReadiness(config, { send: () => { calls++; } }), /owner-only regular file/);
    assert.equal(calls, 0);
  });
}

function transport(chunks, { statusCode = 200, mime = 'application/json' } = {}) {
  let calls = 0;
  return (url, options, respond) => {
    assert.equal(++calls, 1);
    assert.equal(url.href, 'https://127.0.0.1:8443/api/management/report-readiness');
    assert.equal(options.method, 'POST');
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.agent, false);
    assert.equal(options.signal.aborted, false);
    assert.equal(options.cert, 'synthetic-cert');
    const req = new EventEmitter();
    req.end = (payload) => {
      assert.equal(options.headers['Content-Length'], Buffer.byteLength(payload));
      assert.deepEqual(JSON.parse(payload), { id: 'pc1', generation: 2, localSequence: null });
      const response = Readable.from(chunks.map((chunk) => Buffer.from(chunk)));
      Object.assign(response, { statusCode, headers: { 'content-type': mime } });
      respond(response);
    };
    return req;
  };
}

function send(chunks, response) {
  return sendReadiness(new URL(endpoint), { cert: 'synthetic-cert' },
    { id: 'pc1', generation: 2, localSequence: null }, new AbortController().signal,
    transport(chunks, response));
}

test('readiness transport returns all five states and accepts exactly 4096 bytes', async () => {
  for (const state of ['initial', 'behind', 'current', 'ahead', 'suspended']) {
    const body = { ...result, state, collectionOutage: true };
    const json = JSON.stringify(body);
    assert.deepEqual(await send([json, ' '.repeat(4096 - json.length)],
      { mime: 'application/json; charset=utf-8' }), body);
  }
});

test('readiness rejects redirects, other errors, wrong MIME, malformed DTOs and oversized responses', async () => {
  const json = JSON.stringify(result);
  for (const statusCode of [302, 403]) await assert.rejects(send([json], { statusCode }));
  await assert.rejects(send([json], { mime: 'application/jsonp' }));
  await assert.rejects(send([json, ' '.repeat(4097 - json.length)]));
  for (const body of ['', '{', 'null', '[]', JSON.stringify({ ...result, state: 'unknown' }),
    JSON.stringify({ ...result, hasReport: 0 }), JSON.stringify({ ...result, collectionOutage: 'false' }),
    JSON.stringify({ ...result, sequence: 0 }), JSON.stringify({ state: 'current', hasReport: true })]) {
    await assert.rejects(send([body]));
  }
});
