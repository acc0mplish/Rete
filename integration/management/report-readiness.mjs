import { request } from 'node:https';

const responseLimit = 4096;
const states = new Set(['suspended', 'initial', 'behind', 'current', 'ahead']);

async function readResponse(res) {
  const contentType = res.headers['content-type'];
  if (res.statusCode !== 200 || (res.headersDistinct?.['content-type']?.length ?? 1) !== 1 ||
      typeof contentType !== 'string' ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentType)) {
    res.destroy();
    throw new Error('Invalid readiness response');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res) {
    bytes += chunk.length;
    if (bytes > responseLimit) throw new Error('Readiness response too large');
    chunks.push(chunk);
  }
  const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 3 || !states.has(body.state) ||
      typeof body.hasReport !== 'boolean' || typeof body.collectionOutage !== 'boolean') {
    throw new Error('Invalid readiness response');
  }
  return { state: body.state, hasReport: body.hasReport, collectionOutage: body.collectionOutage };
}

export function sendReadiness(reportUrl, tls, body, signal, httpsRequest = request) {
  const url = new URL('/api/management/report-readiness', reportUrl);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      ...tls,
      method: 'POST',
      agent: false,
      rejectUnauthorized: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, (res) => readResponse(res).then(resolve, reject));
    req.on('error', reject);
    req.end(payload);
  });
}
