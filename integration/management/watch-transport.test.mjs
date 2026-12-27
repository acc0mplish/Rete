import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { sendWatchLease, validWatchReply } from './watch-transport.mjs';

const reportUrl = 'https://127.0.0.1:9444/api/management/reports';
const operationId = '38c63b78-4c01-4399-88e6-5adc2521591a';
const claim = {
  action: 'claim', id: 'pc_1', generation: 1, sequence: 2,
  requestId: '84071adc-96ee-4356-a4cb-15212e245f02',
};
const start = { ...claim, action: 'start', operationId, attempt: 1 };
const idle = { state: 'idle' };
const leased = { state: 'leased', operationId, attempt: 1, expiresAt: '2026-12-28T00:00:00.000Z' };
const started = { ...leased, state: 'started' };
const json = JSON.stringify(leased);
const secret = 'synthetic-secret-token';

function exchange(deliver, {
  url = new URL(reportUrl), tls = {}, body = claim, controller = new AbortController(),
  types = ['application/json'], statusCode = 200, inspect = () => {},
} = {}) {
  const req = new PassThrough();
  const res = Object.assign(new PassThrough(), {
    statusCode,
    complete: false,
    headers: types.length ? { 'content-type': types[0] } : {},
    rawHeaders: types.flatMap(value => ['Content-Type', value]),
  });
  const pending = sendWatchLease(url, tls, body, controller.signal, (target, options, respond) => {
    req.end = (payload) => {
      inspect(target, options, payload);
      respond(res);
      deliver(res, req);
    };
    return req;
  });
  return { pending, req, res };
}

function complete(res, payload) {
  res.complete = true;
  res.end(payload);
}

test('posts claim and start to the fixed same-origin endpoint with verified mTLS', async () => {
  const url = new URL(reportUrl);
  const tls = { ca: Buffer.from('ca'), cert: Buffer.from('cert'), key: Buffer.from('key') };
  for (const [body, expected] of [[claim, leased], [start, started], [claim, idle], [start, idle]]) {
    let sent;
    const { pending } = exchange(res => complete(res, JSON.stringify(expected)), {
      url, tls: { ...tls, hostname: 'unexpected', rejectUnauthorized: false }, body,
      inspect: (...args) => { sent = args; },
    });
    assert.deepEqual(await pending, expected);
    const [target, options, payload] = sent;
    assert.equal(url.href, reportUrl);
    assert.equal(target.href, url.origin + '/api/management/report-lease');
    assert.equal(options.method, 'POST');
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.hostname, undefined);
    for (const [key, value] of Object.entries(tls)) assert.equal(options[key], value);
    assert.deepEqual(JSON.parse(payload), body);
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.headers['Content-Length'], Buffer.byteLength(payload));
  }
});

test('accepts split 4096-byte JSON with UTF-8 charset', async () => {
  const { pending } = exchange(res => {
    res.write(json.slice(0, 10));
    setImmediate(() => complete(res, json.slice(10) + ' '.repeat(4096 - json.length)));
  }, { types: ['Application/JSON; Charset="UTF-8"'] });
  assert.deepEqual(await pending, leased);
});

test('validates exact action-specific reply objects', () => {
  assert.ok(validWatchReply(idle, 'claim'));
  assert.ok(validWatchReply(idle, 'start'));
  assert.ok(validWatchReply(leased, 'claim'));
  assert.ok(validWatchReply(started, 'start'));
  assert.equal(validWatchReply(started, 'claim'), false);
  assert.equal(validWatchReply(leased, 'start'), false);
  assert.equal(validWatchReply(idle, 'other'), false);
  for (const invalid of [null, [], Object.create(idle), { ...idle, [Symbol()]: 1 }, { ...idle, attempt: 1 },
    { ...leased, operationId: operationId.toUpperCase() }, { ...leased, attempt: 0 },
    { ...leased, attempt: 4 }, { ...leased, attempt: '1' }, { ...leased, attempt: 1.5 },
    { ...leased, expiresAt: '2026-02-30T00:00:00.000Z' },
    { ...leased, expiresAt: '2026-12-28T00:00:00Z' }]) {
    assert.equal(validWatchReply(invalid, 'claim'), false);
  }
});

test('rejects invalid targets and request fields before dispatch', async () => {
  for (const [url, body] of [
    [reportUrl.replace('https:', 'http:'), claim], [reportUrl + '?query', claim],
    [reportUrl.replace('127.0.0.1', 'user@127.0.0.1'), claim], [reportUrl + '/', claim],
    [reportUrl, { ...claim, id: 'bad/id' }], [reportUrl, { ...claim, requestId: 'pc1' }],
    [reportUrl, { ...claim, sequence: 0 }], [reportUrl, { ...claim, extra: secret }],
    [reportUrl, { ...start, attempt: 4 }], [reportUrl, { ...start, operationId: 'pc1' }],
  ]) {
    let dispatched = false;
    await assert.rejects(sendWatchLease(url, {}, body, new AbortController().signal, () => {
      dispatched = true;
    }), { message: 'Invalid watch lease request' });
    assert.equal(dispatched, false);
  }
});

for (const [label, payload, metadata] of [
  ['a duplicate key', '{"state":"idle","state":"idle"}'],
  ['an escaped duplicate key', '{"state":"idle","\\u0073tate":"idle"}'],
  ['unexpected fields', '{"state":"idle","extra":true}'],
  ['the wrong action state', JSON.stringify(started)],
  ['malformed JSON', json + secret],
  ['invalid UTF-8', Buffer.concat([Buffer.from(json), Buffer.from([0xc0, 0xaf])])],
  ['a UTF-8 BOM', '\uFEFF' + json],
  ['4097 bytes', json.padEnd(4097)],
  ['duplicate content types', json, { types: ['application/json', 'application/json'] }],
  ['joined content types', json, { types: ['application/json, application/json'] }],
  ['missing content type', json, { types: [] }],
  ['the wrong charset', json, { types: ['application/json; charset=iso-8859-1'] }],
  ['a redirect', json, { statusCode: 302 }],
  ['a non-200 success status', json, { statusCode: 201 }],
]) {
  test(`rejects a reply with ${label}`, async () => {
    const { pending, req, res } = exchange(response => complete(response, payload), metadata);
    await assert.rejects(pending, { message: 'Invalid watch lease response' });
    assert.ok(req.destroyed && res.destroyed);
  });
}

for (const [body, reply] of [[claim, leased], [start, started]]) {
  for (const key of ['attempt', '\\u0061ttempt']) {
    test(body.action + ' requires a literal 1, 2 or 3 for ' + key, async () => {
      const receive = token => {
        const payload = JSON.stringify(reply).replace('"attempt":1', '"' + key + '": ' + token);
        return exchange(res => complete(res, payload), { body }).pending;
      };
      for (const attempt of [1, 2, 3]) {
        assert.deepEqual(await receive(String(attempt)), { ...reply, attempt });
      }
      for (const token of ['1.0000000000000001', '2.0', '3e0', '10E-1']) {
        await assert.rejects(receive(token), { message: 'Invalid watch lease response' }, token);
      }
    });
  }
}

for (const [label, disconnect] of [
  ['incomplete end', res => res.end()],
  ['premature close', res => res.destroy()],
  ['response error', res => res.destroy(new Error(secret))],
  ['request error', (_res, req) => req.destroy(new Error(secret))],
  ['request close', (_res, req) => req.destroy()],
  ['cancellation', (_res, _req, controller) => controller.abort(new Error(secret))],
]) {
  test(`discards both streams after ${label}`, { timeout: 2000 }, async () => {
    const controller = new AbortController();
    const { pending, req, res } = exchange((response, request) => {
      response.write(json);
      disconnect(response, request, controller);
    }, { controller });
    await assert.rejects(pending, /^(?:Error: (?:Invalid watch lease response|Watch lease unavailable)|AbortError: Watch lease cancelled)$/);
    assert.ok(req.destroyed && res.destroyed);
  });
}

test('already cancelled calls never dispatch', async () => {
  let dispatched = false;
  await assert.rejects(sendWatchLease(reportUrl, {}, claim, AbortSignal.abort(new Error(secret)), () => {
    dispatched = true;
  }), { name: 'AbortError', message: 'Watch lease cancelled' });
  assert.equal(dispatched, false);
});

test('enforces a ten-second deadline across the whole exchange', async (t) => {
  const timer = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => timer.signal);
  const { pending, req, res } = exchange(response => response.write(json));
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[10_000]]);
  timer.abort(new Error(secret));
  await assert.rejects(pending, { message: 'Watch lease unavailable' });
  assert.ok(req.destroyed && res.destroyed);
});
