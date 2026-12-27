import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { sendReport } from './report.mjs';

const ack = '{"accepted":true}';

function responseStream({ statusCode = 200, contentTypes = ['application/json'] } = {}) {
  return Object.assign(new PassThrough(), {
    statusCode,
    complete: false,
    headers: contentTypes.length ? { 'content-type': contentTypes[0] } : {},
    headersDistinct: contentTypes.length ? { 'content-type': contentTypes } : {},
    rawHeaders: contentTypes.flatMap((value) => ['Content-Type', value]),
  });
}

test('HTTPS transport verifies TLS, supplies mTLS material and rejects non-200 responses', async () => {
  const url = new URL('https://127.0.0.1:9444/api/management/reports');
  const signal = new AbortController().signal;
  const body = { id: 'pc1' };
  const tls = { ca: Buffer.from('ca'), cert: Buffer.from('cert'), key: Buffer.from('key') };
  for (const statusCode of [200, 403]) {
    const pending = sendReport(url, tls, body, signal, (target, options, respond) => {
      assert.equal(target, url);
      assert.equal(options.method, 'POST');
      assert.equal(options.rejectUnauthorized, true);
      for (const [name, value] of Object.entries(tls)) assert.equal(options[name], value);
      const req = new PassThrough();
      req.end = (payload) => {
        assert.equal(payload, JSON.stringify(body));
        assert.equal(options.headers['Content-Length'], Buffer.byteLength(payload));
        const response = responseStream({ statusCode });
        respond(response);
        response.complete = true;
        response.end(ack);
      };
      return req;
    });
    if (statusCode === 200) assert.equal(await pending, undefined);
    else await assert.rejects(pending, /HTTP 403/);
  }
});

function sendResponse(deliver, { controller = new AbortController(), ...metadata } = {}) {
  return sendReport(new URL('https://127.0.0.1:9444/api/management/reports'), {}, {}, controller.signal,
    (_url, { signal }, respond) => {
      const request = new PassThrough();
      const response = responseStream(metadata);
      signal.addEventListener('abort', () => request.destroy(signal.reason), { once: true });
      request.end = () => {
        respond(response);
        deliver(response, request);
      };
      return request;
    });
}

test('accepts a split 4096-byte acknowledgment with UTF-8 media type', async () => {
  await sendResponse((response) => {
    response.write(' '.repeat(4096 - ack.length) + '{"ac');
    setImmediate(() => {
      response.complete = true;
      response.end('cepted":true}');
    });
  }, { contentTypes: ['Application/JSON; Charset=UTF-8'] });
});

const secret = 'synthetic-secret-token';
for (const [label, body, metadata] of [
  ['empty', ''],
  ['false', '{"accepted":false}'],
  ['duplicate keys', '{"accepted":true,"accepted":true}'],
  ['extra field', '{"accepted":true,"extra":0}'],
  ['escaped key', '{"\\u0061ccepted":true}'],
  ['malformed body', '{"accepted":true,' + secret],
  ['invalid UTF-8', Buffer.concat([Buffer.from(ack), Buffer.from([0xc0, 0xaf])])],
  ['UTF-8 BOM', '\uFEFF' + ack],
  ['4097 bytes', ack.padEnd(4097)],
  ['duplicate headers', ack, { contentTypes: ['application/json', 'application/json'] }],
  ['joined header values', ack, { contentTypes: ['application/json, application/json'] }],
  ['missing content type', ack, { contentTypes: [] }],
  ['wrong content type', ack, { contentTypes: ['text/plain'] }],
  ['wrong charset', ack, { contentTypes: ['application/json; charset=iso-8859-1'] }],
  ['non-200 success status', ack, { statusCode: 201 }],
]) {
  test(`rejects acknowledgment with ${label}`, async () => {
    await assert.rejects(sendResponse((response) => {
      response.complete = true;
      response.end(body);
    }, metadata), (error) => {
      assert.ok(error instanceof Error);
      assert.ok(!String(error).includes(secret));
      return true;
    });
  });
}

for (const [label, disconnect] of [
  ['incomplete end', (response) => response.end()],
  ['premature close', (response) => response.destroy()],
  ['response error', (response) => response.destroy(new Error('response disconnected'))],
  ['request error', (_response, request) => request.destroy(new Error('request disconnected'))],
  ['cancellation', (_response, _request, controller) => controller.abort()],
]) {
  test(`rejects acknowledgment after ${label}`, { timeout: 2000 }, async () => {
    const controller = new AbortController();
    await assert.rejects(sendResponse((response, request) => {
      response.write(ack);
      disconnect(response, request, controller);
    }, { controller }));
  });
}
