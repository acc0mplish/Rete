import { isProxy } from 'node:util/types';
import { validPreflight } from './registry/preflight.mjs';
import { hasDuplicateJsonKeys, isDeviceId, validReport } from './registry/validation.mjs';

const maxAgeMs = 45_000;
const maxBytes = 4096;
const fields = ['schemaVersion', 'id', 'generation', 'os', 'profile', 'version', 'sampledAt', 'checks'];
const checkFields = ['install', 'service', 'tray', 'session'];
const bindingFields = ['installation', 'organizationId', 'id', 'generation', 'scope'];
const services = {
  system: ['running', 'stopped', 'unknown'],
  user: ['not-applicable'],
};
const exact = (value, keys) => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
  Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalid = () => new Error('Invalid Windows readiness');

export function snapshotReadinessRecord(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || isProxy(value) || seen.has(value) || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw invalid();
  seen.add(value);
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !field?.enumerable || !Object.hasOwn(field, 'value')) throw invalid();
    const item = field.value;
    if (item !== null && typeof item === 'object') copy[key] = snapshotReadinessRecord(item, seen);
    else if (item === null || ['undefined', 'string', 'boolean', 'number'].includes(typeof item)) copy[key] = item;
    else throw invalid();
  }
  return Object.freeze(copy);
}

function matchesReport(sample, body) {
  const { id, generation, os, version, profile } = sample;
  if (body?.id !== id || body.generation !== generation || body.os !== os || body.version !== version) {
    return false;
  }
  const report = { id, generation, os, version, sequence: 1 };
  for (const key of ['desktopBuild', 'frontendBuild', 'features']) {
    if (!Object.hasOwn(body, key)) continue;
    const claim = body[key];
    if (claim?.profile !== profile) return false;
    report[key] = claim;
  }
  return validReport(report);
}

function readReadiness(raw, owner, input, now) {
  try {
    const body = snapshotReadinessRecord(input);
    const binding = snapshotReadinessRecord(owner);
    if (!Buffer.isBuffer(raw) || raw.length > maxBytes || raw.indexOf(10) !== raw.length - 1 ||
        raw.length < 2 || raw.includes(13)) throw invalid();
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    const sample = JSON.parse(source);
    if (!exact(sample, fields) || !exact(sample.checks, checkFields) ||
        hasDuplicateJsonKeys(source)) throw invalid();
    const { id, generation, os, sampledAt, checks } = sample;
    const { install, service, tray, session } = checks;
    if (sample.schemaVersion !== 1 || os !== 'windows' || sample.profile !== 'full' ||
        !matchesReport(sample, body) ||
        !exact(binding, bindingFields) || !isDeviceId(binding.installation) ||
        !isDeviceId(binding.organizationId) || binding.id !== id || binding.generation !== generation ||
        !['system', 'user'].includes(binding.scope) || install !== binding.scope ||
        !services[install].includes(service) || tray !== 'unknown' || session !== 'unknown' ||
        !Number.isSafeInteger(now) || !Number.isSafeInteger(sampledAt) || sampledAt < 0 ||
        sampledAt > now || now - sampledAt > maxAgeMs) throw invalid();

    const preflight = body.preflight;
    if (!validPreflight(os, preflight)) throw invalid();
    const merged = { ...preflight };
    for (const field of ['install', 'service']) {
      const existing = preflight[field];
      const observed = checks[field];
      if (existing === 'unknown') merged[field] = observed;
      else if (observed !== 'unknown' && observed !== existing) throw invalid();
    }
    return { body: Object.freeze({ ...body, preflight: Object.freeze(merged) }), sampledAt };
  } catch {
    throw invalid();
  }
}

export function parseWindowsReadiness(raw, binding, body, now = Date.now()) {
  return readReadiness(raw, binding, body, now).body.preflight;
}

export function prepareWindowsReadiness(raw, binding, body) {
  let wall = Date.now();
  let monotonic = performance.now();
  if (!Number.isFinite(monotonic)) throw invalid();
  const started = monotonic;
  const { body: report, sampledAt } = readReadiness(raw, binding, body, wall);
  const remaining = maxAgeMs - (wall - sampledAt);
  return {
    body: report,
    preflight: report.preflight,
    check() {
      const now = Date.now();
      const elapsed = performance.now();
      if (!Number.isSafeInteger(now) || !Number.isFinite(elapsed) || now < wall ||
          elapsed < monotonic || now - sampledAt > maxAgeMs || elapsed - started > remaining) {
        throw invalid();
      }
      wall = now;
      monotonic = elapsed;
    },
  };
}
