import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { BODY_LIMIT, RequestError } from './http.mjs';
import { mobileReportBody } from './mobile-body.mjs';

const VALID = {
  organizationId: 'org1', siteId: 'site1', deviceId: 'device1', generation: 1,
  observationEpoch: 1, sequence: 1, platform: 'android', role: 'controller',
};

function request(raw, { contentType = 'application/json', contentLength } = {}) {
  const req = new Readable({ read() {} });
  req.headers = {};
  req.headersDistinct = {};
  if (contentType !== undefined) {
    req.headers['content-type'] = contentType;
    req.headersDistinct['content-type'] = [contentType];
  }
  if (contentLength !== undefined) req.headers['content-length'] = String(contentLength);
  req.push(raw);
  req.push(null);
  return req;
}

async function withFlag(value, fn) {
  const previous = process.env.RETE_MOBILE_REPORTS;
  if (value === undefined) delete process.env.RETE_MOBILE_REPORTS;
  else process.env.RETE_MOBILE_REPORTS = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.RETE_MOBILE_REPORTS;
    else process.env.RETE_MOBILE_REPORTS = previous;
  }
}

async function rejects(promise, status, code) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof RequestError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test('mobile reports are disabled unless RETE_MOBILE_REPORTS is 1', async () => {
  await withFlag(undefined, () => rejects(mobileReportBody(request(JSON.stringify(VALID))), 404, 'not-found'));
  await withFlag('0', () => rejects(mobileReportBody(request(JSON.stringify(VALID))), 404, 'not-found'));
});

test('accepts a strict JSON valid report when enabled', async () => {
  await withFlag('1', async () => {
    const body = await mobileReportBody(request(JSON.stringify(VALID), {
      contentType: 'application/json; charset=utf-8',
    }));
    assert.deepEqual(body, VALID);
  });
});

test('rejects duplicate JSON keys as invalid-report', async () => {
  await withFlag('1', () => rejects(
    mobileReportBody(request('{"organizationId":"org1","organizationId":"org1"}')),
    400, 'invalid-report',
  ));
});

test('rejects invalid report shapes as invalid-report', async () => {
  await withFlag('1', async () => {
    await rejects(mobileReportBody(request('null')), 400, 'invalid-report');
    await rejects(mobileReportBody(request(JSON.stringify({ ...VALID, role: 'share' }))), 400, 'invalid-report');
    await rejects(mobileReportBody(request(JSON.stringify({ ...VALID, generation: 0 }))), 400, 'invalid-report');
  });
});

test('requires exactly one JSON content type header', async () => {
  await withFlag('1', async () => {
    const missing = request(JSON.stringify(VALID));
    delete missing.headers['content-type'];
    delete missing.headersDistinct['content-type'];
    await rejects(mobileReportBody(missing), 400, 'invalid-report');
    await rejects(mobileReportBody(request(JSON.stringify(VALID), { contentType: 'text/plain' })), 400, 'invalid-report');
    const duplicate = request(JSON.stringify(VALID));
    duplicate.headersDistinct['content-type'] = ['application/json', 'application/json'];
    await rejects(mobileReportBody(duplicate), 400, 'invalid-report');
  });
});

test('bounds the request body', async () => {
  await withFlag('1', () => rejects(
    mobileReportBody(request(JSON.stringify(VALID), { contentLength: BODY_LIMIT + 1 })),
    413, 'body-too-large',
  ));
});
