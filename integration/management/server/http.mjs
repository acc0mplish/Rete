import { open, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseWatchRetry } from '../registry/parse-watch-retry.mjs';
import { validFeatureQuery } from '../registry/features.mjs';
import {
  validAssignmentGap, validCertificateState, validDesktopChange, validPreflightChange, validReportMode, validVersionSource,
} from '../registry/page.mjs';
import { validPolicyReport } from '../registry/policy-filter.mjs';
import { validateReportLease } from '../registry/report-lease-input.mjs';
import { validReportEvidence } from '../registry/validation.mjs';
import { versionStates } from '../registry/versions.mjs';
import { positiveInteger, validId } from './config.mjs';

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.woff', 'font/woff'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
]);
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:", "font-src 'self' data:", "connect-src 'self'",
  "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
].join('; ');
const CLIENT_QUERY_KEYS = new Set([
  'q', 'site', 'group', 'os', 'status', 'sort', 'direction', 'cursor', 'limit', 'versionState',
  'feature', 'featureStatus', 'reportMode', 'policyReport', 'assignmentGap', 'versionSource', 'desktopChange',
  'preflightChange', 'certificateState',
]);
const SORT_FIELDS = ['name', 'lastReportAt', 'version'];

export const BODY_LIMIT = 4096;
export const BODY_TIMEOUT = 5000;

export function headers(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

export function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

export function fail(res, status, code) {
  json(res, status, { code });
}

export function rejectRequest(res, status, code) {
  res.setHeader('Connection', 'close');
  fail(res, status, code);
}

export class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export function target(req) {
  const raw = req.url;
  if (!raw?.startsWith('/') || raw.startsWith('//') || raw.includes('#')) return null;
  const query = raw.indexOf('?');
  const path = query === -1 ? raw : raw.slice(0, query);
  return { path, params: new URLSearchParams(query === -1 ? '' : raw.slice(query + 1)) };
}

export function validClientQuery(params) {
  const seen = new Set();
  for (const key of params.keys()) {
    if (!CLIENT_QUERY_KEYS.has(key) || seen.has(key)) return false;
    seen.add(key);
  }
  const sort = params.get('sort');
  const versionState = params.get('versionState');
  return (sort === null || SORT_FIELDS.includes(sort)) &&
    (versionState === null || versionStates.includes(versionState)) &&
    validReportMode(params.get('reportMode')) &&
    validVersionSource(params.get('versionSource')) &&
    validDesktopChange(params.get('desktopChange')) &&
    validPreflightChange(params.get('preflightChange')) &&
    validCertificateState(params.get('certificateState')) &&
    validAssignmentGap(params.get('assignmentGap')) &&
    validPolicyReport(params.get('policyReport')) &&
    validFeatureQuery(params.get('feature'), params.get('featureStatus'));
}

export async function serveStatic(path, root, res) {
  let segments;
  try {
    segments = path === '/' ? ['index.html'] : path.slice(1).split('/').map(decodeURIComponent);
  } catch {
    return fail(res, 404, 'not-found');
  }
  if (segments.some(segment => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(segment))) {
    return fail(res, 404, 'not-found');
  }
  const filePath = join(root, ...segments);
  const type = MIME.get(extname(filePath));
  if (!type || (path !== '/' && type.startsWith('text/html'))) return fail(res, 404, 'not-found');

  let file;
  try {
    const resolved = await realpath(filePath);
    const boundary = path === '/' ? filePath : join(root, 'assets') + sep;
    if (path === '/' ? resolved !== boundary : !resolved.startsWith(boundary)) {
      return fail(res, 404, 'not-found');
    }
    file = await open(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) return fail(res, 404, 'not-found');
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size });
    await pipeline(file.createReadStream({ autoClose: false }), res);
  } catch (error) {
    if (res.headersSent || res.destroyed) return res.destroy();
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return fail(res, 404, 'not-found');
    throw error;
  } finally {
    await file?.close();
  }
}

async function readBody(req, limit, invalidCode) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timeout = invalidCode === 'invalid-assignment'
      ? new RequestError(400, invalidCode) : new RequestError(408, 'request-timeout');
    const timer = setTimeout(() => finish(timeout), BODY_TIMEOUT);
    function finish(error) {
      clearTimeout(timer);
      req.off('data', data);
      req.off('end', finish);
      req.off('close', close);
      if (error) {
        req.pause();
        reject(error);
      } else {
        resolve(Buffer.concat(chunks, size));
      }
    }
    function close() {
      finish(new RequestError(400, invalidCode));
    }
    function data(chunk) {
      size += chunk.length;
      if (size > limit) finish(new RequestError(413, 'body-too-large'));
      else chunks.push(chunk);
    }
    req.on('data', data);
    req.once('end', finish);
    req.once('close', close);
  });
}

export async function readJson(req, limit, invalidCode, flatFieldCount) {
  if (Number(req.headers['content-length']) > limit) {
    throw new RequestError(413, 'body-too-large');
  }
  const bytes = await readBody(req, limit, invalidCode);
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const body = JSON.parse(source);
    // Flat commands have one colon outside quoted strings per field, including duplicates.
    if (flatFieldCount !== undefined &&
        source.match(/"(?:[^"\\]|\\.)*"|:/gs)?.filter(token => token === ':').length !== flatFieldCount) {
      throw new SyntaxError('Unexpected JSON field count');
    }
    return body;
  } catch {
    throw new RequestError(400, invalidCode);
  }
}

export function hasJsonType(req) {
  return /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '');
}

export async function teamBookBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  return readJson(req, BODY_LIMIT, 'invalid-query');
}

export async function assignmentBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) throw new RequestError(415, 'unsupported-media-type');
  return readJson(req, 32 * 1024, 'invalid-assignment');
}

export async function policyPreviewBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  return readJson(req, 32 * 1024, 'invalid-preview');
}

export async function preflightPreviewBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const code = 'invalid-preflight-preview';
  const body = await readJson(req, 32 * 1024, code);
  if (!body || Object.keys(body).length !== 1 || !validVersionedTargets(body.targets, 120)) {
    throw new RequestError(400, code);
  }
  return body;
}

function validVersionedTargets(targets, maxTargets = 100) {
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > maxTargets) return false;
  const seen = new Set();
  for (const target of targets) {
    if (!target || Object.keys(target).length !== 2 || !validId(target.id) ||
        !isHex32(target.editVersion) || seen.has(target.id)) return false;
    seen.add(target.id);
  }
  return true;
}

export async function watchBatchBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const code = 'invalid-watch-batch';
  const body = await readJson(req, 32 * 1024, code);
  if (!body || Object.keys(body).length !== 2 ||
      !validOperationId(body.operationId) || !validVersionedTargets(body.targets)) {
    throw new RequestError(400, code);
  }
  return body;
}

export async function watchRetryBody(req, parentOperationId) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  return parseWatchRetry(parentOperationId, await readJson(req, 64 * 1024, 'invalid-watch-batch'));
}

export async function reportControlBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const body = await readJson(req, BODY_LIMIT, 'invalid-control');
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      (body.action !== 'suspend' && body.action !== 'resume') ||
      typeof body.revision !== 'string' || body.revision.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(body.revision)) {
    throw new RequestError(400, 'invalid-control');
  }
  return body;
}

export async function reportWatchBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const body = await readJson(req, BODY_LIMIT, 'invalid-watch');
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 3 ||
      (body.action !== 'start' && body.action !== 'cancel') ||
      !validOperationId(body.operationId) || body.operationId.length !== 36 ||
      typeof body.revision !== 'string' || body.revision.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(body.revision)) {
    throw new RequestError(400, 'invalid-watch');
  }
  return body;
}

export async function enrollmentReviewBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const invalid = 'invalid-enrollment-review';
  const body = await readJson(req, BODY_LIMIT, invalid);
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 3 ||
      (body.action !== 'approve' && body.action !== 'revoke') ||
      ![body.revision, body.spkiSha256].every(value =>
        typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value))) {
    throw new RequestError(400, invalid);
  }
  return body;
}

function isHex32(value) {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

export async function fieldRecoveryBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const invalid = 'invalid-field-recovery';
  const body = await readJson(req, BODY_LIMIT, invalid, 3);
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 3 || !isHex32(body.controlRevision) || !isHex32(body.revision) ||
      (body.action !== 'request' && body.action !== 'confirm')) {
    throw new RequestError(400, invalid);
  }
  return body;
}

export async function enrollmentExceptionBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const invalid = 'invalid-enrollment-exception';
  const body = await readJson(req, BODY_LIMIT, invalid, 3);
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 3 || !isHex32(body.revision)) {
    throw new RequestError(400, invalid);
  }
  if (body.reason === null && body.retry === null) return body;
  if (['identity', 'approval', 'network', 'installation', 'other'].includes(body.reason) &&
      ['blocked', 'ready', 'scheduled'].includes(body.retry)) return body;
  throw new RequestError(400, invalid);
}

function isCanonicalBase64Url(value, byteLength) {
  if (typeof value !== 'string' || value.length !== Math.ceil(byteLength * 8 / 6)) return false;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === byteLength && bytes.toString('base64url') === value;
}

export async function enrollmentProofBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const invalid = 'invalid-enrollment-proof';
  const body = await readJson(req, BODY_LIMIT, invalid);
  if (!body || typeof body !== 'object' || Array.isArray(body) || !isHex32(body.revision)) {
    throw new RequestError(400, invalid);
  }
  const fields = Object.keys(body).length;
  if (body.action === 'challenge' && fields === 2) return body;
  if (body.action === 'verify' && fields === 5 && isHex32(body.nonce) &&
      isCanonicalBase64Url(body.publicKey, 44) && isCanonicalBase64Url(body.signature, 64)) {
    return body;
  }
  throw new RequestError(400, invalid);
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const nonemptyIdentifier = value => typeof value === 'string' && value.trim().length > 0;

export async function enrollmentCodeBody(req, installation = false) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const invalid = 'invalid-enrollment-code';
  const body = await readJson(req, BODY_LIMIT, invalid);
  if (!body || typeof body !== 'object' || Array.isArray(body) || !isHex32(body.revision)) {
    throw new RequestError(400, invalid);
  }
  const fields = Object.keys(body).length;
  if (installation) {
    if (fields === 7 && validId(body.id) && nonemptyIdentifier(body.organizationId) &&
        nonemptyIdentifier(body.siteId) && typeof body.code === 'string' && body.code.length === 32 &&
        /^[0-9a-f]{32}$/.test(body.code) && isCanonicalBase64Url(body.publicKey, 44) &&
        Buffer.from(body.publicKey, 'base64url').subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX) &&
        isCanonicalBase64Url(body.signature, 64)) return body;
  } else if (fields === 2 && typeof body.verifiedAt === 'string' &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(body.verifiedAt)) {
    const timestamp = Date.parse(body.verifiedAt);
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString() === body.verifiedAt) return body;
  }
  throw new RequestError(400, invalid);
}

export function decodeSiteId(segment) {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  const bytes = Buffer.from(segment, 'base64url');
  if (bytes.toString('base64url') !== segment) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function siteReviewBody(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const body = await readJson(req, BODY_LIMIT, 'invalid-review');
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 2 ||
      (body.action !== 'acknowledge' && body.action !== 'claim') ||
      typeof body.revision !== 'string' || body.revision.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(body.revision)) {
    throw new RequestError(400, 'invalid-review');
  }
  return body;
}

export function validOperationId(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

export function assignmentOperationId(req) {
  const values = req.headersDistinct['x-rete-operation-id'];
  if (values === undefined) return undefined;
  if (values.length !== 1 || !validOperationId(values[0])) {
    throw new RequestError(400, 'invalid-assignment');
  }
  return values[0];
}

function readReportCommand(req, invalidCode) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(400, invalidCode);
  }
  return readJson(req, BODY_LIMIT, invalidCode);
}

export async function reportLeaseBody(req) {
  const body = await readReportCommand(req, 'invalid-report-lease');
  validateReportLease(body);
  return body;
}

export async function reportReadinessBody(req) {
  const invalidCode = 'invalid-readiness';
  const body = await readReportCommand(req, invalidCode);
  if (!body || Array.isArray(body) || typeof body !== 'object' ||
      Object.keys(body).length !== 3 || !validId(body.id) || !positiveInteger(body.generation) ||
      (body.localSequence !== null &&
        (!positiveInteger(body.localSequence) || body.localSequence >= Number.MAX_SAFE_INTEGER))) {
    throw new RequestError(400, invalidCode);
  }
  return body;
}

export async function reportBody(req) {
  if (!hasJsonType(req)) throw new RequestError(400, 'invalid-report');
  const body = await readJson(req, BODY_LIMIT, 'invalid-report');
  if (!body || Array.isArray(body) || typeof body !== 'object' ||
    !validReportEvidence(body) || !validId(body.id) ||
    !positiveInteger(body.generation) || !positiveInteger(body.sequence) ||
    !['windows', 'macos', 'linux'].includes(body.os) ||
    typeof body.version !== 'string' || !body.version.trim() || body.version.length > 128 ||
    /[\x00-\x1f\x7f]/.test(body.version)) {
    throw new RequestError(400, 'invalid-report');
  }
  return body;
}
