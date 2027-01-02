import { request } from 'node:https';

const REPORT_PATH = '/api/management/reports';
const POLICY_PATH = '/api/management/console/policy';
const RESPONSE_LIMIT = 64 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_VERSION = Number.MAX_SAFE_INTEGER;
const MAX_WINDOW_MS = 5 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const JSON_TYPE = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i;
const SUPPORTED_MODULES = new Set(['terminal', 'clipboard.text-image']);
const ACTIONS = new Set(['deny', 'approval_required', 'allow']);
const MODES = new Set(['enforce', 'recommend']);
const PULL_RESPONSE_KEYS = ['deliveryId', 'revision', 'policies', 'issuedAt', 'expiresAt', 'receipt'];
const POLICY_KEYS = ['id', 'module', 'action', 'mode', 'version'];
const RECEIPT_RESPONSE_KEYS = ['deliveryId', 'revision', 'outcome', 'recordedAt'];
const RECEIPTS = new Set([null, 'received', 'applied', 'rejected']);

const invalidConfiguration = () => new Error('Invalid console policy configuration');
const invalidResponse = () => new Error('Invalid console policy response');
const transportFailure = () => new Error('Console policy exchange unavailable');

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value) || Object.keys(value).length !== keys.length) return false;
  return keys.every((key) => Object.hasOwn(value, key));
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function positiveCounter(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_VERSION;
}

function timestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_VERSION;
}

function validTls(tls) {
  if (tls === null || typeof tls !== 'object' || Array.isArray(tls)) return false;
  return ['ca', 'cert', 'key'].every((name) => {
    const value = tls[name];
    return (Buffer.isBuffer(value) || value instanceof Uint8Array || typeof value === 'string') &&
      value.length > 0;
  });
}

function targetUrl(url) {
  const input = new URL(url);
  if (input.protocol !== 'https:' || input.hostname !== '127.0.0.1' ||
      input.pathname !== REPORT_PATH || input.href !== input.origin + REPORT_PATH) {
    throw invalidConfiguration();
  }
  const target = new URL(input.href);
  target.pathname = POLICY_PATH;
  if (target.href !== target.origin + POLICY_PATH) throw invalidConfiguration();
  return target;
}

function parsePullResponse(body) {
  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    throw invalidResponse();
  }
  if (!hasExactKeys(raw, PULL_RESPONSE_KEYS) ||
      typeof raw.deliveryId !== 'string' || !UUID_PATTERN.test(raw.deliveryId) ||
      !positiveCounter(raw.revision) ||
      !Array.isArray(raw.policies) ||
      !timestamp(raw.issuedAt) || !timestamp(raw.expiresAt) ||
      raw.expiresAt <= raw.issuedAt ||
      raw.expiresAt - raw.issuedAt > MAX_WINDOW_MS ||
      !RECEIPTS.has(raw.receipt)) {
    throw invalidResponse();
  }
  const ids = new Set();
  const policies = [];
  for (const policy of raw.policies) {
    if (!hasExactKeys(policy, POLICY_KEYS) ||
        typeof policy.id !== 'string' || policy.id.length < 1 || policy.id.length > 256 ||
        ids.has(policy.id) ||
        !SUPPORTED_MODULES.has(policy.module) ||
        !ACTIONS.has(policy.action) ||
        !MODES.has(policy.mode) ||
        !positiveCounter(policy.version)) {
      throw invalidResponse();
    }
    ids.add(policy.id);
    policies.push({
      id: policy.id,
      module: policy.module,
      action: policy.action,
      mode: policy.mode,
      version: policy.version,
    });
  }
  return Object.freeze({
    deliveryId: raw.deliveryId,
    revision: raw.revision,
    policies: Object.freeze(policies),
    issuedAt: raw.issuedAt,
    expiresAt: raw.expiresAt,
    receipt: raw.receipt,
  });
}

function parseReceiptResponse(body, deliveryId, revision, issuedAt, expiresAt) {
  let raw;
  try {
    raw = JSON.parse(body);
  } catch {
    throw invalidResponse();
  }
  if (!hasExactKeys(raw, RECEIPT_RESPONSE_KEYS) ||
      raw.deliveryId !== deliveryId ||
      raw.revision !== revision ||
      raw.outcome !== 'received' ||
      !timestamp(raw.recordedAt) ||
      raw.recordedAt < issuedAt || raw.recordedAt >= expiresAt) {
    throw invalidResponse();
  }
}

function hasJsonType(res) {
  const rawTypes = res.rawHeaders?.filter((name, index) =>
    index % 2 === 0 && name.toLowerCase() === 'content-type');
  const count = rawTypes?.length ?? res.headersDistinct?.['content-type']?.length ?? 1;
  const value = res.headers?.['content-type'];
  return count === 1 && typeof value === 'string' && JSON_TYPE.test(value);
}

function readResponse(res, settle) {
  const invalid = () => settle(invalidResponse());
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
    settle(null, body);
  });
  res.on('data', (chunk) => {
    bytes += chunk.length;
    if (!Buffer.isBuffer(chunk) || bytes > RESPONSE_LIMIT) return invalid();
    chunks.push(chunk);
  });
}

function postJson(target, tls, payload, signal, requestImpl) {
  const body = JSON.stringify(payload);
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  return new Promise((resolve, reject) => {
    let req;
    let response;
    let settled = false;
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      deadline.removeEventListener('abort', abort);
      if (error) {
        reject(error);
        response?.destroy();
        req?.destroy?.();
      } else {
        resolve(value);
      }
    };
    const abort = () => {
      if (signal.aborted) settle(new DOMException('Console policy exchange cancelled', 'AbortError'));
      else settle(transportFailure());
    };
    if (deadline.aborted) return abort();
    deadline.addEventListener('abort', abort, { once: true });
    try {
      req = requestImpl(target, {
        ca: tls.ca,
        cert: tls.cert,
        key: tls.key,
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        signal: deadline,
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, (res) => {
        res.on('error', () => settle(transportFailure()));
        if (settled) return res.destroy();
        response = res;
        if (res.statusCode !== 200) {
          const status = Number.isInteger(res.statusCode) ? res.statusCode : 'unknown';
          return settle(new Error(`Console policy request rejected (HTTP ${status})`));
        }
        readResponse(res, settle);
      });
      req.on('error', () => settle(transportFailure()));
      req.once('close', () => {
        if (!response) settle(transportFailure());
      });
      if (settled) req.destroy?.();
      else req.end(body);
    } catch {
      settle(transportFailure());
    }
  });
}

export function receiveConsolePolicy(url, tls, { id, generation, sequence }, signal, requestImpl = request) {
  let target;
  try {
    target = targetUrl(url);
    if (!validTls(tls) ||
        !validId(id) || !positiveCounter(generation) ||
        !Number.isSafeInteger(sequence) || sequence < 0 || sequence > MAX_VERSION ||
        !signal || typeof signal.aborted !== 'boolean' ||
        typeof signal.addEventListener !== 'function' ||
        typeof signal.removeEventListener !== 'function' ||
        typeof requestImpl !== 'function') {
      throw invalidConfiguration();
    }
  } catch {
    return Promise.reject(invalidConfiguration());
  }
  return (async () => {
    const pulled = await postJson(target, tls, { action: 'pull', id, generation, sequence }, signal, requestImpl);
    const response = parsePullResponse(pulled);
    if (response.receipt !== null) return;
    const receipt = {
      action: 'receipt',
      id,
      generation,
      sequence,
      deliveryId: response.deliveryId,
      revision: response.revision,
      outcome: 'received',
      observations: [],
    };
    const acknowledged = await postJson(target, tls, receipt, signal, requestImpl);
    parseReceiptResponse(
      acknowledged, response.deliveryId, response.revision, response.issuedAt, response.expiresAt,
    );
  })();
}
