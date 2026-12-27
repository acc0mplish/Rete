import { request } from 'node:https';

const responseLimit = 4096;
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i;
const acceptedBody = /^[ \t\r\n]*\{[ \t\r\n]*"accepted"[ \t\r\n]*:[ \t\r\n]*true[ \t\r\n]*\}[ \t\r\n]*$/;

function hasJsonType(res) {
  const rawTypes = res.rawHeaders?.filter((name, index) =>
    index % 2 === 0 && name.toLowerCase() === 'content-type');
  const count = rawTypes?.length ?? res.headersDistinct?.['content-type']?.length ?? 1;
  const value = res.headers?.['content-type'];
  return count === 1 && typeof value === 'string' && jsonType.test(value);
}

function readAck(res, settle) {
  const invalid = () => settle(new Error('Invalid report acknowledgement'));
  if (!hasJsonType(res) || res.aborted || res.destroyed) return invalid();
  const chunks = [];
  let bytes = 0;
  res.once('aborted', invalid);
  res.once('close', () => {
    if (!res.readableEnded) invalid();
  });
  res.once('end', () => {
    if (res.complete !== true || res.aborted) return invalid();
    let body;
    try {
      body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
    } catch {
      return invalid();
    }
    if (acceptedBody.test(body)) settle();
    else invalid();
  });
  res.on('data', (chunk) => {
    bytes += chunk.length;
    if (!Buffer.isBuffer(chunk) || bytes > responseLimit) return invalid();
    chunks.push(chunk);
  });
}

export function sendReport(url, tls, body, signal, httpsRequest = request) {
  const payload = JSON.stringify(body);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  return new Promise((resolve, reject) => {
    let req;
    let response;
    let settled = false;
    const settle = (error) => {
      if (settled) return;
      settled = true;
      deadline.removeEventListener('abort', abort);
      if (error) {
        reject(error);
        response?.destroy();
        req?.destroy?.();
      } else {
        resolve();
      }
    };
    const transportFailure = () => settle(new Error('Report acknowledgement unavailable'));
    const abort = () => {
      if (signal.aborted) settle(new DOMException('Report cancelled', 'AbortError'));
      else transportFailure();
    };
    if (deadline.aborted) return abort();
    deadline.addEventListener('abort', abort, { once: true });
    try {
      req = httpsRequest(url, {
        ...tls,
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        signal: deadline,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      }, (res) => {
        res.on('error', transportFailure);
        if (settled) return res.destroy();
        response = res;
        if (res.statusCode !== 200) {
          const status = Number.isInteger(res.statusCode) ? res.statusCode : 'unknown';
          return settle(new Error(`Report rejected (HTTP ${status})`));
        }
        readAck(res, settle);
      });
      req.on('error', transportFailure);
      req.once('close', () => {
        if (!response) transportFailure();
      });
      if (settled) req.destroy?.();
      else req.end(payload);
    } catch {
      transportFailure();
    }
  });
}
