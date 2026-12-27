import { request } from 'node:https';
import { validateReportLease } from './registry/report-lease-input.mjs';
import { isOperationId } from './registry/receipts.mjs';

const responseLimit = 4096;
const reportPath = '/api/management/reports';
const leasePath = '/api/management/report-lease';
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i;
const leaseFields = ['state', 'operationId', 'attempt', 'expiresAt'];

export function validWatchReply(reply, action) {
  if ((action !== 'claim' && action !== 'start') || reply === null || typeof reply !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(reply)) ||
      !Object.hasOwn(reply, 'state')) return false;

  const keyCount = Reflect.ownKeys(reply).length;
  if (reply.state === 'idle') return keyCount === 1;
  if (keyCount !== leaseFields.length || !leaseFields.every(key => Object.hasOwn(reply, key)) ||
      reply.state !== (action === 'claim' ? 'leased' : 'started') ||
      !isOperationId(reply.operationId) || !Number.isInteger(reply.attempt) ||
      reply.attempt < 1 || reply.attempt > 3 || typeof reply.expiresAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(reply.expiresAt)) return false;

  const expires = Date.parse(reply.expiresAt);
  return Number.isFinite(expires) && new Date(expires).toISOString() === reply.expiresAt;
}

function hasJsonType(res) {
  const rawTypes = res.rawHeaders?.filter((name, index) =>
    index % 2 === 0 && name.toLowerCase() === 'content-type');
  const count = rawTypes?.length ?? res.headersDistinct?.['content-type']?.length ?? 1;
  const value = res.headers?.['content-type'];
  return count === 1 && typeof value === 'string' && jsonType.test(value);
}

function readReply(res, action, settle) {
  const invalid = () => settle(new Error('Invalid watch lease response'));
  if (res.statusCode !== 200 || !hasJsonType(res) || res.aborted || res.destroyed) return invalid();
  const chunks = [];
  let bytes = 0;
  res.once('aborted', invalid);
  res.once('close', () => {
    if (!res.readableEnded) invalid();
  });
  res.once('end', () => {
    if (res.complete !== true || res.aborted) return invalid();
    try {
      const body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
      const reply = JSON.parse(body, (key, value, context) => {
        // A decimal can round to an allowed integer during parsing.
        if (key === 'attempt' && !['1', '2', '3'].includes(context.source)) {
          throw new SyntaxError('Invalid attempt token');
        }
        return value;
      });
      // JSON.parse keeps only the last value for a duplicate key. Valid replies are flat,
      // so each member must have one colon outside a quoted string.
      const memberCount = body.match(/"(?:[^"\\]|\\.)*"|:/gs)?.filter(token => token === ':').length;
      if (validWatchReply(reply, action) && memberCount === Reflect.ownKeys(reply).length) {
        return settle(null, reply);
      }
    } catch {
      return invalid();
    }
    invalid();
  });
  res.on('data', (chunk) => {
    if (!Buffer.isBuffer(chunk)) return invalid();
    bytes += chunk.length;
    if (bytes > responseLimit) return invalid();
    chunks.push(chunk);
  });
}

export async function sendWatchLease(url, tls, body, signal, httpsRequest = request) {
  let target;
  let payload;
  let action;
  try {
    const reportUrl = new URL(url);
    if (reportUrl.protocol !== 'https:' || reportUrl.href !== reportUrl.origin + reportPath) {
      throw new Error();
    }
    target = new URL(leasePath, reportUrl.origin);
    payload = JSON.stringify(body);
    const wireBody = JSON.parse(payload);
    validateReportLease(wireBody);
    action = wireBody.action;
  } catch {
    throw new Error('Invalid watch lease request');
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  return new Promise((resolve, reject) => {
    let req;
    let response;
    let settled = false;
    const settle = (error, reply) => {
      if (settled) return;
      settled = true;
      deadline.removeEventListener('abort', abort);
      if (error) {
        reject(error);
        response?.destroy();
        req?.destroy();
      } else {
        resolve(reply);
      }
    };
    const transportFailure = () => settle(new Error('Watch lease unavailable'));
    const abort = () => {
      if (signal.aborted) settle(new DOMException('Watch lease cancelled', 'AbortError'));
      else transportFailure();
    };
    if (deadline.aborted) return abort();
    deadline.addEventListener('abort', abort, { once: true });
    try {
      const { ca, cert, key } = tls;
      req = httpsRequest(target, {
        ca, cert, key,
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        signal: deadline,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        res.on('error', transportFailure);
        if (settled) return res.destroy();
        response = res;
        readReply(res, action, settle);
      });
      req.on('error', transportFailure);
      req.once('close', () => {
        if (!response || !response.readableEnded) transportFailure();
      });
      if (settled) req.destroy();
      else req.end(payload);
    } catch {
      transportFailure();
    }
  });
}
