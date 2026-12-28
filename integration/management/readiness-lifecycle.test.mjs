import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { sendReadiness } from './report-readiness.mjs';

const reportUrl = new URL('https://readiness.invalid/api/management/reports');
const body = { id: 'synthetic-installation', generation: 2, localSequence: 7 };
const tls = {
  ca: Buffer.from('synthetic-ca'),
  cert: Buffer.from('synthetic-certificate'),
  key: Buffer.from('synthetic-private-key'),
};
const reply = { state: 'current', hasReport: false, collectionOutage: false };
const rawReply = Buffer.from(JSON.stringify(reply));
const secret = 'synthetic-error-detail';
const localPath = '/synthetic/private/readiness-state.json';
const transportError = () => new Error(`${secret} ${localPath} ${tls.key} ${rawReply}`);
const testOptions = { timeout: 2000 };

function start({ controller = new AbortController(), destroyRequest = true } = {}) {
  const req = new EventEmitter();
  const requests = [];
  const payloads = [];
  let destroys = 0;
  let respond;
  req.end = payload => payloads.push(payload);
  if (destroyRequest) {
    req.destroy = () => {
      destroys++;
      req.emit('close');
    };
  }
  const pending = sendReadiness(reportUrl, tls, body, controller.signal, (target, options, callback) => {
    requests.push({ target, options });
    respond = callback;
    return req;
  });
  return {
    pending, req, controller, requests, payloads,
    get destroys() { return destroys; },
    receive() {
      const res = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        rawHeaders: ['Content-Type', 'application/json'],
        complete: false,
      });
      respond(res);
      return res;
    },
  };
}

function assertSinglePost(exchange) {
  assert.equal(exchange.requests.length, 1);
  const [{ target, options }] = exchange.requests;
  assert.equal(target.href, 'https://readiness.invalid/api/management/report-readiness');
  assert.equal(options.method, 'POST');
  assert.deepEqual(exchange.payloads, [JSON.stringify(body)]);
}

function rejectsSafely(pending, name = 'Error') {
  return assert.rejects(pending, error => {
    assert.equal(error.name, name);
    const diagnostic = inspect(error, { showHidden: true, depth: null });
    for (const value of [secret, localPath, rawReply.toString(), ...Object.values(tls).map(String)]) {
      assert.equal(diagnostic.includes(value), false, 'error exposed synthetic input');
    }
    return true;
  });
}

test('pre-cancelled readiness never opens or sends a request', testOptions, async () => {
  const controller = new AbortController();
  controller.abort(transportError());
  const exchange = start({ controller });
  await rejectsSafely(exchange.pending, 'AbortError');
  assert.deepEqual(exchange.requests, []);
  assert.deepEqual(exchange.payloads, []);
});

for (const [label, name, fail] of [
  ['cancellation', 'AbortError', ({ controller }) => controller.abort(transportError())],
  ['request error', 'Error', ({ req }) => req.emit('error', transportError())],
  ['request close', 'Error', ({ req }) => req.emit('close')],
]) {
  for (const afterHeaders of [false, true]) {
    test(`readiness handles ${label} ${afterHeaders ? 'during the reply' : 'before headers'}`, testOptions, async () => {
      const exchange = start();
      const rejection = rejectsSafely(exchange.pending, name);
      const res = afterHeaders ? exchange.receive() : undefined;
      res?.write(rawReply);
      fail(exchange);
      await rejection;
      assertSinglePost(exchange);
      assert.equal(exchange.destroys, 1);
      const discardedResponse = res ?? exchange.receive();
      assert.equal(discardedResponse.destroyed, true);
    });
  }
}

for (const [label, fail] of [
  ['response error', res => res.emit('error', transportError())],
  ['response abort', res => res.emit('aborted')],
  ['early response close', res => res.emit('close')],
  ['incomplete response end', res => res.end()],
]) {
  test(`readiness cleans up after ${label}`, testOptions, async () => {
    const exchange = start();
    const rejection = rejectsSafely(exchange.pending);
    const res = exchange.receive();
    res.write(rawReply);
    fail(res);
    await rejection;
    assertSinglePost(exchange);
    assert.equal(exchange.destroys, 1);
    assert.equal(res.destroyed, true);
  });
}

test('readiness deadline covers the reply and fails with a regular error', testOptions, async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const exchange = start();
  const rejection = rejectsSafely(exchange.pending);
  const res = exchange.receive();
  res.write(rawReply);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[10_000]]);
  deadline.abort(new DOMException(secret, 'TimeoutError'));
  await rejection;
  assertSinglePost(exchange);
  assert.equal(exchange.destroys, 1);
  assert.equal(res.destroyed, true);
});

test('late readiness signals cannot repeat cleanup or accept a failed reply', testOptions, async () => {
  const exchange = start();
  const rejection = rejectsSafely(exchange.pending);
  const res = exchange.receive();
  res.write(rawReply);
  res.emit('aborted');
  res.complete = true;
  res.emit('end');
  res.emit('close');
  exchange.req.emit('close');
  exchange.controller.abort(transportError());
  await rejection;
  assertSinglePost(exchange);
  assert.equal(exchange.destroys, 1);
  assert.equal(res.destroyed, true);
});

test('readiness success ignores duplicate end and subsequent cancellation', testOptions, async () => {
  const exchange = start();
  const res = exchange.receive();
  res.complete = true;
  res.end(rawReply);
  assert.deepEqual(await exchange.pending, reply);
  res.emit('end');
  exchange.controller.abort(transportError());
  assertSinglePost(exchange);
  assert.equal(exchange.destroys, 0);
});

test('readiness cleans up the response when the request has no destroy method', testOptions, async () => {
  const exchange = start({ destroyRequest: false });
  const rejection = rejectsSafely(exchange.pending, 'AbortError');
  const res = exchange.receive();
  exchange.controller.abort(transportError());
  await rejection;
  assertSinglePost(exchange);
  assert.equal(res.destroyed, true);
});
