import { RequestError } from '../server/http.mjs';

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BINDING_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SITE_PATTERN = /^[\p{L}\p{M}\p{N} _-]{1,64}$/u;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
const MAX_RTT_MS = 600_000;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_MS = 5 * 60 * 1000;
const HISTORY_LIMIT = 100;

const PERMISSION_KEYS = Object.freeze([
  'desktop', 'virtualDisplay', 'window', 'terminal', 'fileTransfer', 'privacy', 'requireOtp',
]);
const ROUTES = new Set(['direct', 'relay']);
const PAIRINGS = new Set(['paired', 'unpaired']);
const AUTHS = new Set(['verified', 'expired', 'pending']);
const ERRORS = new Set(['update-failed', 'policy-mismatch', 'permission-required', 'disk-low']);

const READ_KEYS = ['id'];
const PERMISSION_WRITE_KEYS = ['id', 'generation', 'version', 'permissions'];
const INGEST_KEYS = [
  'id', 'generation', 'sequence', 'observedAt', 'disk', 'route', 'rttMs', 'pairing', 'auth', 'error',
  'appliedVersion',
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS console_telemetry_state (
  organization_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL,
  site TEXT NOT NULL,
  observed_at INTEGER,
  disk_total INTEGER,
  disk_free INTEGER,
  route TEXT,
  rtt_ms INTEGER,
  pairing TEXT,
  auth TEXT,
  error TEXT,
  applied_version INTEGER,
  confirmed_applied_version INTEGER,
  last_sequence INTEGER NOT NULL,
  PRIMARY KEY (organization_id, device_id, binding)
);
CREATE TABLE IF NOT EXISTS console_telemetry_policy (
  organization_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL,
  site TEXT NOT NULL,
  version INTEGER NOT NULL,
  permissions TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, device_id, binding)
);
CREATE TABLE IF NOT EXISTS console_telemetry_history (
  sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  requested_version INTEGER,
  applied_version INTEGER,
  changed_permissions TEXT
);
CREATE TABLE IF NOT EXISTS console_telemetry_observation (
  sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  requested_version INTEGER,
  applied_version INTEGER
);
`;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value) || Object.keys(value).length !== keys.length) return false;
  return keys.every(key => Object.hasOwn(value, key));
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validBinding(value) {
  return typeof value === 'string' && BINDING_PATTERN.test(value);
}

function validSite(value) {
  return typeof value === 'string' && SITE_PATTERN.test(value) && value.trim() !== '';
}

function validCounter(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum && value <= MAX_COUNTER;
}

function validPermissions(value) {
  return hasExactKeys(value, PERMISSION_KEYS) &&
    PERMISSION_KEYS.every(key => typeof value[key] === 'boolean');
}

function permissionObject(value) {
  const permissions = {};
  for (const key of PERMISSION_KEYS) permissions[key] = value[key];
  return permissions;
}

function parseStoredPermissions(source) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!validPermissions(parsed)) throw new RequestError(503, 'unavailable');
  return permissionObject(parsed);
}

function parseStoredChanged(source) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!Array.isArray(parsed) || !parsed.every(key => PERMISSION_KEYS.includes(key))) {
    throw new RequestError(503, 'unavailable');
  }
  return parsed;
}

function validDisk(value) {
  if (value === null) return true;
  if (!hasExactKeys(value, ['totalBytes', 'freeBytes'])) return false;
  return Number.isSafeInteger(value.totalBytes) && value.totalBytes >= 1 &&
    Number.isSafeInteger(value.freeBytes) && value.freeBytes >= 0 &&
    value.freeBytes <= value.totalBytes;
}

function validIngestBody(body, now) {
  if (!hasExactKeys(body, INGEST_KEYS)) return false;
  return validId(body.id) &&
    validCounter(body.generation, 1) &&
    validCounter(body.sequence, 0) &&
    Number.isSafeInteger(body.observedAt) && body.observedAt > 0 &&
    body.observedAt <= now + MAX_FUTURE_MS && body.observedAt >= now - MAX_AGE_MS &&
    validDisk(body.disk) &&
    (body.route === null || ROUTES.has(body.route)) &&
    (body.rttMs === null ||
      (Number.isSafeInteger(body.rttMs) && body.rttMs >= 0 && body.rttMs <= MAX_RTT_MS)) &&
    (body.pairing === null || PAIRINGS.has(body.pairing)) &&
    (body.auth === null || AUTHS.has(body.auth)) &&
    (body.error === null || ERRORS.has(body.error)) &&
    (body.appliedVersion === null || validCounter(body.appliedVersion, 0));
}

function validReadPayload(payload) {
  return hasExactKeys(payload, READ_KEYS) && validId(payload.id);
}

function validPermissionWritePayload(payload) {
  return hasExactKeys(payload, PERMISSION_WRITE_KEYS) &&
    validId(payload.id) &&
    validCounter(payload.generation, 1) &&
    validCounter(payload.version, 0) &&
    validPermissions(payload.permissions);
}

function validConsoleRecord(record, id) {
  return isPlainObject(record) &&
    record.id === id &&
    validSite(record.site) &&
    validCounter(record.generation, 1) &&
    validBinding(record.binding) &&
    validCounter(record.sequence, 0) &&
    typeof record.hasReport === 'boolean' &&
    typeof record.suspended === 'boolean';
}

function organizationId(config) {
  const id = config?.organization?.id;
  if (typeof id !== 'string' || id.length < 1 || id.length > 64) {
    throw new RequestError(400, 'invalid-config');
  }
  return id;
}

function ensureSchema(db) {
  if (!db || typeof db.exec !== 'function' ||
      typeof db.prepare !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  db.exec(SCHEMA);
  const columns = db.prepare('PRAGMA table_info(console_telemetry_state)').all();
  if (!columns.some(column => column?.name === 'confirmed_applied_version')) {
    db.exec('ALTER TABLE console_telemetry_state ADD COLUMN confirmed_applied_version INTEGER');
  }
}

function mapRegistryError(error, admin) {
  if (error instanceof RequestError) {
    if (error.status === 401) return new RequestError(401, 'unauthenticated');
    if (!admin) return new RequestError(403, 'forbidden');
    return error;
  }
  if (typeof error?.status === 'number' && typeof error?.code === 'string' && error.code.length > 0) {
    if (error.status === 401) return new RequestError(401, 'unauthenticated');
    if (!admin) return new RequestError(403, 'forbidden');
    return new RequestError(error.status, error.code);
  }
  return new RequestError(503, 'unavailable');
}

function authorizeDevice(ctx, id, admin) {
  if (!ctx.registry || typeof ctx.registry.consoleDevice !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  let record;
  try {
    record = ctx.registry.consoleDevice(ctx.member, id);
  } catch (error) {
    throw mapRegistryError(error, admin);
  }
  if (!validConsoleRecord(record, id)) {
    throw new RequestError(admin ? 404 : 403, admin ? 'not-found' : 'forbidden');
  }
  return record;
}

function readPolicy(db, organization, id, binding) {
  const row = db.prepare(`
    SELECT version, permissions FROM console_telemetry_policy
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get(organization, id, binding);
  if (!row) return null;
  if (!validCounter(row.version, 0)) throw new RequestError(503, 'unavailable');
  return { version: row.version, permissions: parseStoredPermissions(row.permissions) };
}

function historyEntry(row) {
  const entry = { at: row.at, event: row.event };
  if (Number.isSafeInteger(row.requested_version)) entry.requestedVersion = row.requested_version;
  if (Number.isSafeInteger(row.applied_version)) entry.appliedVersion = row.applied_version;
  if (row.changed_permissions !== null) {
    entry.changedPermissions = parseStoredChanged(row.changed_permissions);
  }
  return entry;
}

function readHistory(db, organization, id, binding) {
  const rows = db.prepare(`
    SELECT at, event, requested_version, applied_version, changed_permissions
    FROM console_telemetry_history
    WHERE organization_id = ? AND device_id = ? AND binding = ?
    ORDER BY sequence_id DESC LIMIT ?
  `).all(organization, id, binding, HISTORY_LIMIT);
  return rows.reverse().map(historyEntry);
}

function insertHistory(db, organization, id, binding, generation, entry) {
  const requestedVersion = Number.isSafeInteger(entry.requestedVersion)
    ? entry.requestedVersion
    : null;
  const appliedVersion = Number.isSafeInteger(entry.appliedVersion)
    ? entry.appliedVersion
    : null;
  const changedPermissions = Array.isArray(entry.changedPermissions)
    ? JSON.stringify(entry.changedPermissions)
    : null;
  db.prepare(`
    INSERT INTO console_telemetry_history
      (organization_id, device_id, binding, generation, at, event,
       requested_version, applied_version, changed_permissions)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(organization, id, binding, generation, entry.at, entry.event,
    requestedVersion, appliedVersion, changedPermissions);
  db.prepare(`
    DELETE FROM console_telemetry_history
    WHERE organization_id = ? AND device_id = ? AND binding = ?
      AND sequence_id NOT IN (
        SELECT sequence_id FROM console_telemetry_history
        WHERE organization_id = ? AND device_id = ? AND binding = ?
        ORDER BY sequence_id DESC LIMIT ?
      )
  `).run(organization, id, binding, organization, id, binding, HISTORY_LIMIT);
}

function assertReporting(record) {
  if (!record.hasReport) throw new RequestError(409, 'no-report');
  if (record.suspended) throw new RequestError(409, 'suspended');
}

function isReportStale(state, record, now) {
  const observedAt = Number.isSafeInteger(state?.observed_at) ? state.observed_at : null;
  const reportMatches = state !== undefined &&
    Number.isSafeInteger(state.last_sequence) && state.last_sequence === record.sequence;
  return observedAt === null || now - observedAt > STALE_MS ||
    !record.hasReport || record.suspended || !reportMatches;
}

function requireWritableTelemetry(db, organization, record, now) {
  assertReporting(record);
  const state = db.prepare(`
    SELECT observed_at, last_sequence
    FROM console_telemetry_state
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get(organization, record.id, record.binding);
  if (isReportStale(state, record, now)) {
    throw new RequestError(409, 'stale-telemetry');
  }
}

function telemetryView(db, { organization, id, now, record, admin }) {
  const binding = record.binding;
  const state = db.prepare(`
    SELECT observed_at, disk_total, disk_free, route, rtt_ms, pairing, auth, error,
      applied_version, last_sequence
    FROM console_telemetry_state
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get(organization, id, binding);
  const policy = readPolicy(db, organization, id, binding);
  const observedAt = Number.isSafeInteger(state?.observed_at) ? state.observed_at : null;
  const disk = state && Number.isSafeInteger(state.disk_total) &&
    Number.isSafeInteger(state.disk_free) && state.disk_free <= state.disk_total
    ? { totalBytes: state.disk_total, freeBytes: state.disk_free }
    : null;
  const route = ROUTES.has(state?.route) ? state.route : null;
  const rttMs = Number.isSafeInteger(state?.rtt_ms) && state.rtt_ms >= 0 && state.rtt_ms <= MAX_RTT_MS
    ? state.rtt_ms
    : null;
  const pairing = PAIRINGS.has(state?.pairing) ? state.pairing : null;
  const auth = AUTHS.has(state?.auth) ? state.auth : null;
  const error = ERRORS.has(state?.error) ? state.error : null;
  const appliedVersion = Number.isSafeInteger(state?.applied_version) &&
    state.applied_version >= 0 && state.applied_version <= MAX_COUNTER
    ? state.applied_version
    : null;
  const stale = isReportStale(state, record, now);
  return {
    id,
    generation: admin ? record.generation : null,
    observedAt,
    stale,
    disk,
    route,
    rttMs,
    pairing,
    auth,
    error,
    version: admin ? (policy ? policy.version : 0) : null,
    permissions: admin && policy ? permissionObject(policy.permissions) : null,
    appliedVersion: admin ? appliedVersion : null,
    history: admin ? readHistory(db, organization, id, binding) : [],
  };
}

function readTelemetry(ctx, payload) {
  if (!ctx || !ctx.member) throw new RequestError(401, 'unauthenticated');
  const now = ctx.now;
  if (!Number.isSafeInteger(now) || now < 0) throw new RequestError(400, 'invalid-time');
  if (!validReadPayload(payload)) throw new RequestError(400, 'invalid-telemetry');
  const admin = ctx.admin === true;
  const organization = organizationId(ctx.config);
  ensureSchema(ctx.db);
  const { id } = payload;
  const record = authorizeDevice(ctx, id, admin);
  return telemetryView(ctx.db, { organization, id, now, record, admin });
}

function requireAdmin(ctx) {
  if (typeof ctx.requireAdmin === 'function') {
    ctx.requireAdmin();
  } else if (ctx.admin !== true) {
    throw new RequestError(403, 'forbidden');
  }
}

function changedPermissionKeys(previous, next) {
  const baseline = previous ?? {};
  return PERMISSION_KEYS.filter(key => (baseline[key] === true) !== next[key]);
}

function writePermissions(ctx, payload) {
  if (!ctx || !ctx.member) throw new RequestError(401, 'unauthenticated');
  requireAdmin(ctx);
  const now = ctx.now;
  if (!Number.isSafeInteger(now) || now < 0) throw new RequestError(400, 'invalid-time');
  if (!validPermissionWritePayload(payload)) throw new RequestError(400, 'invalid-telemetry');
  const organization = organizationId(ctx.config);
  ensureSchema(ctx.db);
  const { id, version, permissions } = payload;
  const record = authorizeDevice(ctx, id, true);
  if (payload.generation !== record.generation) throw new RequestError(409, 'stale-generation');
  requireWritableTelemetry(ctx.db, organization, record, now);
  const binding = record.binding;
  const generation = record.generation;
  const current = readPolicy(ctx.db, organization, id, binding);
  const currentVersion = current ? current.version : 0;
  if (version !== currentVersion) throw new RequestError(409, 'stale-version');
  if (currentVersion >= MAX_COUNTER) throw new RequestError(409, 'version-limit');
  const nextVersion = currentVersion + 1;
  const normalized = permissionObject(permissions);
  const changed = changedPermissionKeys(current ? current.permissions : null, normalized);
  ctx.db.prepare(`
    INSERT OR REPLACE INTO console_telemetry_policy
      (organization_id, device_id, binding, generation, site, version, permissions, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(organization, id, binding, generation, record.site, nextVersion,
    JSON.stringify(normalized), now);
  insertHistory(ctx.db, organization, id, binding, generation, {
    at: now,
    event: 'permissions-requested',
    requestedVersion: nextVersion,
    changedPermissions: changed,
  });
  if (typeof ctx.audit === 'function') {
    ctx.audit('telemetry.permissions.requested', id,
      `version ${nextVersion} requested for generation ${generation}`);
  }
  requireAdmin(ctx);
  const fresh = authorizeDevice(ctx, id, true);
  if (fresh.generation !== record.generation) {
    throw new RequestError(409, 'stale-generation');
  }
  if (fresh.binding !== binding || fresh.site !== record.site) {
    throw new RequestError(409, 'scope-changed');
  }
  requireWritableTelemetry(ctx.db, organization, fresh, now);
  return telemetryView(ctx.db, { organization, id, now, record: fresh, admin: true });
}

export function telemetry(ctx, action, payload) {
  if (action === 'telemetry.read') return readTelemetry(ctx, payload);
  if (action === 'telemetry.permissions') return writePermissions(ctx, payload);
  throw new RequestError(404, 'unknown-action');
}

function readConsoleBinding(registry, id, generation, fingerprint) {
  if (!registry || typeof registry.consoleBinding !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  let binding;
  try {
    binding = registry.consoleBinding(id, generation, fingerprint);
  } catch (error) {
    if (error instanceof RequestError) {
      if ([401, 403, 404].includes(error.status)) throw new RequestError(403, 'forbidden');
      throw error;
    }
    if (typeof error?.status === 'number' && typeof error?.code === 'string' && error.code.length > 0) {
      if ([401, 403, 404].includes(error.status)) throw new RequestError(403, 'forbidden');
      throw new RequestError(error.status, error.code);
    }
    throw new RequestError(503, 'unavailable');
  }
  if (!validConsoleRecord(binding, id) || binding.generation !== generation) {
    throw new RequestError(403, 'forbidden');
  }
  return binding;
}

function stateMatchesBody(previous, body) {
  const total = body.disk ? body.disk.totalBytes : null;
  const free = body.disk ? body.disk.freeBytes : null;
  return previous.observed_at === body.observedAt &&
    previous.disk_total === total &&
    previous.disk_free === free &&
    previous.route === body.route &&
    previous.rtt_ms === body.rttMs &&
    previous.pairing === body.pairing &&
    previous.auth === body.auth &&
    previous.error === body.error &&
    previous.applied_version === body.appliedVersion;
}

export function ingestTelemetry(environment, body, fingerprint) {
  const { db, registry, config, now } = environment ?? {};
  const organization = organizationId(config);
  if (!Number.isSafeInteger(now) || now < 0) throw new RequestError(400, 'invalid-time');
  if (!validIngestBody(body, now)) throw new RequestError(400, 'invalid-telemetry');
  if (typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new RequestError(403, 'forbidden');
  }
  const record = readConsoleBinding(registry, body.id, body.generation, fingerprint);
  assertReporting(record);
  const id = record.id;
  const generation = record.generation;
  const binding = record.binding;
  const site = record.site;
  const sequence = body.sequence;
  if (sequence !== record.sequence) {
    throw new RequestError(409,
      sequence < record.sequence ? 'stale-sequence' : 'sequence-mismatch');
  }
  ensureSchema(db);
  const previous = db.prepare(`
    SELECT observed_at, disk_total, disk_free, route, rtt_ms, pairing, auth, error,
      applied_version, confirmed_applied_version, last_sequence
    FROM console_telemetry_state
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get(organization, id, binding);
  if (previous && Number.isSafeInteger(previous.last_sequence) &&
      sequence < previous.last_sequence) {
    throw new RequestError(409, 'stale-sequence');
  }
  if (previous && Number.isSafeInteger(previous.observed_at) &&
      body.observedAt < previous.observed_at) {
    throw new RequestError(409, 'stale-observation');
  }
  const policy = readPolicy(db, organization, id, binding);
  const policyVersion = policy ? policy.version : 0;
  if (previous && Number.isSafeInteger(previous.last_sequence) &&
      previous.last_sequence === sequence) {
    if (previous.observed_at !== body.observedAt) {
      throw new RequestError(409, 'conflict');
    }
    if (!stateMatchesBody(previous, body)) {
      throw new RequestError(409, 'conflict');
    }
    return {
      version: policyVersion,
      permissions: policy ? permissionObject(policy.permissions) : null,
    };
  }
  const previousWatermark = Number.isSafeInteger(previous?.confirmed_applied_version)
    ? previous.confirmed_applied_version
    : Number.isSafeInteger(previous?.applied_version)
      ? previous.applied_version
      : null;
  const { appliedVersion } = body;
  if (appliedVersion !== null) {
    if (appliedVersion > policyVersion) {
      throw new RequestError(409, 'invalid-applied-version');
    }
    if (previousWatermark !== null && appliedVersion < previousWatermark) {
      throw new RequestError(409, 'invalid-applied-version');
    }
  }
  const watermark = appliedVersion === null
    ? previousWatermark
    : previousWatermark === null
      ? appliedVersion
      : Math.max(previousWatermark, appliedVersion);
  const { observedAt, disk, route, rttMs, pairing, auth, error } = body;
  db.prepare(`
    INSERT OR REPLACE INTO console_telemetry_state
      (organization_id, device_id, binding, generation, site, observed_at,
       disk_total, disk_free, route, rtt_ms, pairing, auth, error,
       applied_version, confirmed_applied_version, last_sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(organization, id, binding, generation, site, observedAt,
    disk ? disk.totalBytes : null, disk ? disk.freeBytes : null,
    route, rttMs, pairing, auth, error, appliedVersion, watermark, sequence);
  if (appliedVersion !== null &&
      (previousWatermark === null || appliedVersion > previousWatermark)) {
    insertHistory(db, organization, id, binding, generation, {
      at: observedAt,
      event: 'version-applied',
      requestedVersion: policyVersion,
      appliedVersion,
    });
  }
  db.prepare(`
    INSERT INTO console_telemetry_observation
      (organization_id, device_id, binding, generation, observed_at, sequence,
       requested_version, applied_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(organization, id, binding, generation, observedAt, sequence,
    policy ? policy.version : null, appliedVersion);
  return {
    version: policyVersion,
    permissions: policy ? permissionObject(policy.permissions) : null,
  };
}
