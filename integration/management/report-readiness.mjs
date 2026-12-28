import { request } from 'node:https';
import { parseReadinessReply } from './readiness-reply.mjs';

const responseLimit = 4096;
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i;

function hasJsonType(res) {
  const rawTypes = res.rawHeaders?.filter((name, index) =>
    index % 2 === 0 && name.toLowerCase() === 'content-type');
  const count = rawTypes?.length ?? res.headersDistinct?.['content-type']?.length ?? 1;
  const value = res.headers?.['content-type'];
  return count === 1 && typeof value === 'string' && jsonType.test(value);
}

function readReply(res, localSequence, settle) {
  const invalid = () => settle(new Error('Invalid readiness response'));
  if (res.statusCode !== 200 || !hasJsonType(res) || res.aborted || res.destroyed) return invalid();

  const chunks = [];
  let bytes = 0;
  res.once('aborted', invalid);
  res.once('close', invalid);
  res.once('end', () => {
    if (res.complete !== true || res.aborted) return invalid();
    let reply;
    try {
      reply = parseReadinessReply(Buffer.concat(chunks, bytes), localSequence);
    } catch {
      return invalid();
    }
    settle(null, reply);
  });
  res.on('data', (chunk) => {
    if (!Buffer.isBuffer(chunk) || chunk.length > responseLimit - bytes) return invalid();
    bytes += chunk.length;
    if (chunk.length > 0) chunks.push(chunk);
  });
}

export function sendReadiness(reportUrl, tls, body, signal, httpsRequest = request) {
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
        req?.destroy?.();
      } else {
        resolve(reply);
      }
    };
    const transportFailure = () => settle(new Error('Readiness response unavailable'));
    const abort = () => {
      if (signal.aborted) settle(new DOMException('Readiness check cancelled', 'AbortError'));
      else transportFailure();
    };
    if (deadline.aborted) return abort();
    deadline.addEventListener('abort', abort, { once: true });
    try {
      const url = new URL('/api/management/report-readiness', reportUrl);
      const payload = JSON.stringify(body);
      const { localSequence } = JSON.parse(payload);
      const options = {
        ...tls,
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        signal: deadline,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      };
      if (settled) return;
      req = httpsRequest(url, options, (res) => {
        res.on('error', transportFailure);
        if (settled) return res.destroy();
        response = res;
        readReply(res, localSequence, settle);
      });
      req.on('error', transportFailure);
      req.once('close', transportFailure);
      if (settled) req.destroy?.();
      else req.end(payload);
    } catch {
      transportFailure();
    }
  });
}
