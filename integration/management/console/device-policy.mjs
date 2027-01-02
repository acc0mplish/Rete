import { randomUUID } from 'node:crypto';
import { RequestError } from '../server/http.mjs';
import { desiredPolicies } from './policy.mjs';
import { readPolicyDeliveryState } from './policy-delivery-state.mjs';

const DELIVERY_TTL_MS = 5 * 60 * 1000;
const MAX_REVISION = Number.MAX_SAFE_INTEGER;
const POLICY_SAVEPOINT = 'rete_device_policy';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BINDING_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const GROUP_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const EDIT_VERSION_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const PULL_KEYS = ['action', 'id', 'generation', 'sequence'];
const RECEIPT_KEYS = [
  'action', 'id', 'generation', 'sequence', 'deliveryId', 'revision', 'outcome', 'observations',
];
const OBSERVATION_KEYS = ['id', 'version', 'local', 'effective'];
const OUTCOMES = new Set(['received', 'rejected', 'applied']);
const LOCAL_DECISIONS = new Set(['allow', 'deny']);
const EFFECTIVE_DECISIONS = new Set(['deny', 'approval_required', 'allow']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS console_device_policy_delivery (
  organization_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  site TEXT NOT NULL,
  group_id TEXT,
  edit_version TEXT NOT NULL,
  content_json TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, device_id, binding)
);
CREATE TABLE IF NOT EXISTS console_device_policy_receipt (
  sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL,
  site TEXT NOT NULL,
  group_id TEXT,
  edit_version TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  report_sequence INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('received', 'rejected', 'applied')),
  observations_json TEXT NOT NULL,
  policies_json TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  UNIQUE (organization_id, device_id, binding, delivery_id, outcome)
);
CREATE TABLE IF NOT EXISTS console_device_policy_event (
  sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  rule_count INTEGER NOT NULL,
  observation_count INTEGER NOT NULL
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
  return typeof value === 'string' && value.trim() !== '' && value.length <= 128;
}

function validGroupId(value) {
  return value === null || (typeof value === 'string' && GROUP_PATTERN.test(value));
}

function validEditVersion(value) {
  return typeof value === 'string' && EDIT_VERSION_PATTERN.test(value);
}

function validCounter(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum && value <= MAX_REVISION;
}

function organizationId(config) {
  const id = config?.organization?.id;
  if (typeof id !== 'string' || id.length < 1 || id.length > 64) {
    throw new RequestError(400, 'invalid-config');
  }
  return id;
}

function ensureSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  db.exec(SCHEMA);
}

export function ensureDevicePolicySchema(db) {
  ensureSchema(db);
}

function withSavepoint(db, operation) {
  db.exec(`SAVEPOINT ${POLICY_SAVEPOINT}`);
  try {
    const result = operation();
    db.exec(`RELEASE SAVEPOINT ${POLICY_SAVEPOINT}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${POLICY_SAVEPOINT}`);
    } catch {
      // Preserve the original error even if savepoint recovery fails.
    }
    try {
      db.exec(`RELEASE SAVEPOINT ${POLICY_SAVEPOINT}`);
    } catch {
      // Preserve the original error and any outer transaction.
    }
    throw error;
  }
}

function parseBody(body) {
  if (!isPlainObject(body)) throw new RequestError(400, 'invalid-device-policy');
  if (body.action === 'pull') {
    if (!hasExactKeys(body, PULL_KEYS)) throw new RequestError(400, 'invalid-device-policy');
    if (!validId(body.id) ||
        !validCounter(body.generation, 1) ||
        !validCounter(body.sequence, 0)) {
      throw new RequestError(400, 'invalid-device-policy');
    }
    return {
      action: 'pull',
      id: body.id,
      generation: body.generation,
      sequence: body.sequence,
    };
  }
  if (body.action === 'receipt') {
    if (!hasExactKeys(body, RECEIPT_KEYS)) throw new RequestError(400, 'invalid-device-policy');
    if (!validId(body.id) ||
        !validCounter(body.generation, 1) ||
        !validCounter(body.sequence, 0) ||
        typeof body.deliveryId !== 'string' || !UUID_PATTERN.test(body.deliveryId) ||
        !validCounter(body.revision, 1) ||
        !OUTCOMES.has(body.outcome) ||
        !Array.isArray(body.observations)) {
      throw new RequestError(400, 'invalid-device-policy');
    }
    if (body.outcome !== 'applied' && body.observations.length !== 0) {
      throw new RequestError(400, 'invalid-device-policy');
    }
    const observations = [];
    const seen = new Set();
    for (const raw of body.observations) {
      if (!hasExactKeys(raw, OBSERVATION_KEYS)) {
        throw new RequestError(400, 'invalid-device-policy');
      }
      if (typeof raw.id !== 'string' || raw.id.length < 1 || raw.id.length > 128 ||
          seen.has(raw.id) ||
          !validCounter(raw.version, 1) ||
          !LOCAL_DECISIONS.has(raw.local) ||
          !EFFECTIVE_DECISIONS.has(raw.effective) ||
          (raw.local === 'deny' && raw.effective !== 'deny')) {
        throw new RequestError(400, 'invalid-device-policy');
      }
      seen.add(raw.id);
      observations.push({
        id: raw.id,
        version: raw.version,
        local: raw.local,
        effective: raw.effective,
      });
    }
    return {
      action: 'receipt',
      id: body.id,
      generation: body.generation,
      sequence: body.sequence,
      deliveryId: body.deliveryId,
      revision: body.revision,
      outcome: body.outcome,
      observations,
    };
  }
  throw new RequestError(400, 'invalid-device-policy');
}

function readPolicyBinding(registry, id, generation, fingerprint) {
  if (!registry || typeof registry.consolePolicyBinding !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  let binding;
  try {
    binding = registry.consolePolicyBinding(id, generation, fingerprint);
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
  if (!isPlainObject(binding) ||
      !validId(binding.id) || binding.id !== id ||
      !validCounter(binding.generation, 1) || binding.generation !== generation ||
      !validBinding(binding.binding) ||
      !validSite(binding.site) ||
      !validCounter(binding.sequence, 0) ||
      !validGroupId(binding.groupId ?? null) ||
      !validEditVersion(binding.editVersion)) {
    throw new RequestError(403, 'forbidden');
  }
  return {
    id: binding.id,
    generation: binding.generation,
    binding: binding.binding,
    site: binding.site,
    sequence: binding.sequence,
    groupId: binding.groupId ?? null,
    editVersion: binding.editVersion,
  };
}

function readDelivery(db, organization, id, binding) {
  return db.prepare(`
    SELECT delivery_id AS deliveryId, revision, generation, site, group_id AS groupId,
           edit_version AS editVersion, content_json AS contentJson,
           issued_at AS issuedAt, expires_at AS expiresAt
    FROM console_device_policy_delivery
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get(organization, id, binding);
}

function deliveryMatchesCurrent(delivery, record, contentJson, now) {
  if (!delivery) return false;
  return delivery.generation === record.generation &&
    delivery.site === record.site &&
    (delivery.groupId ?? null) === record.groupId &&
    delivery.editVersion === record.editVersion &&
    delivery.contentJson === contentJson &&
    Number.isSafeInteger(delivery.issuedAt) &&
    Number.isSafeInteger(delivery.expiresAt) &&
    now >= delivery.issuedAt &&
    now < delivery.expiresAt;
}

function pull(environment, request, record) {
  const { db, now } = environment;
  const organization = environment.organization;
  const policies = desiredPolicies({
    db,
    organizationId: organization,
    groupId: record.groupId,
  });
  const contentJson = JSON.stringify(policies);
  const existing = readDelivery(db, organization, record.id, record.binding);
  const state = readPolicyDeliveryState({
    db,
    organization,
    record,
    policies,
    now,
  });
  if (existing &&
      state !== 'unverified' &&
      deliveryMatchesCurrent(existing, record, contentJson, now)) {
    return {
      deliveryId: existing.deliveryId,
      revision: Number(existing.revision),
      policies,
      issuedAt: Number(existing.issuedAt),
      expiresAt: Number(existing.expiresAt),
      receipt: state === 'pending' ? null : state,
    };
  }

  const previousRevision = existing ? Number(existing.revision) : 0;
  if (!Number.isSafeInteger(previousRevision) || previousRevision < 0 ||
      previousRevision >= MAX_REVISION) {
    throw new RequestError(409, 'revision-limit');
  }
  const revision = previousRevision + 1;
  const deliveryId = randomUUID();
  const issuedAt = now;
  const expiresAt = now + DELIVERY_TTL_MS;

  return withSavepoint(db, () => {
    const write = db.prepare(`
      INSERT INTO console_device_policy_delivery
        (organization_id, device_id, binding, delivery_id, revision, generation, site,
         group_id, edit_version, content_json, issued_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (organization_id, device_id, binding) DO UPDATE SET
        delivery_id = excluded.delivery_id,
        revision = excluded.revision,
        generation = excluded.generation,
        site = excluded.site,
        group_id = excluded.group_id,
        edit_version = excluded.edit_version,
        content_json = excluded.content_json,
        issued_at = excluded.issued_at,
        expires_at = excluded.expires_at
    `).run(
      organization,
      record.id,
      record.binding,
      deliveryId,
      revision,
      record.generation,
      record.site,
      record.groupId,
      record.editVersion,
      contentJson,
      issuedAt,
      expiresAt,
    );
    if (!write || write.changes !== 1) {
      throw new RequestError(503, 'unavailable');
    }
    if (typeof environment.audit === 'function') {
      environment.audit(
        'device-policy.delivered',
        record.id,
        `revision ${revision} issued for generation ${record.generation}`,
      );
    }
    return { deliveryId, revision, policies, issuedAt, expiresAt, receipt: null };
  });
}

function assertReceiptTransition(state, request) {
  if (state === 'unverified') {
    throw new RequestError(409, 'invalid-transition');
  }
  if (state === 'pending') {
    if (request.outcome !== 'received') {
      throw new RequestError(409, 'invalid-transition');
    }
    return;
  }
  if (state === 'received') {
    if (request.outcome === 'received') {
      throw new RequestError(409, 'duplicate-receipt');
    }
    return;
  }
  if (state === 'applied' || state === 'rejected') {
    throw new RequestError(409, 'duplicate-receipt');
  }
  throw new RequestError(409, 'invalid-transition');
}

function assertAppliedObservations(request, policies) {
  if (request.outcome !== 'applied') return;
  const expected = new Map(policies.map(policy => [policy.id, policy.version]));
  if (request.observations.length !== expected.size) {
    throw new RequestError(409, 'observation-mismatch');
  }
  for (const observation of request.observations) {
    if (expected.get(observation.id) !== observation.version) {
      throw new RequestError(409, 'observation-mismatch');
    }
  }
}

function receipt(environment, request, record) {
  const { db, now } = environment;
  const organization = environment.organization;
  const policies = desiredPolicies({
    db,
    organizationId: organization,
    groupId: record.groupId,
  });
  const contentJson = JSON.stringify(policies);
  const delivery = readDelivery(db, organization, record.id, record.binding);
  if (!delivery || delivery.deliveryId !== request.deliveryId) {
    throw new RequestError(409, 'stale-delivery');
  }
  if (Number(delivery.revision) !== request.revision) {
    throw new RequestError(409, 'stale-revision');
  }
  if (delivery.generation !== record.generation ||
      delivery.site !== record.site ||
      (delivery.groupId ?? null) !== record.groupId ||
      delivery.editVersion !== record.editVersion) {
    throw new RequestError(409, 'stale-scope');
  }
  if (delivery.contentJson !== contentJson) {
    throw new RequestError(409, 'stale-delivery');
  }
  if (now >= Number(delivery.expiresAt)) {
    throw new RequestError(409, 'delivery-expired');
  }
  if (now < Number(delivery.issuedAt)) {
    throw new RequestError(409, 'delivery-not-active');
  }

  const state = readPolicyDeliveryState({
    db,
    organization,
    record,
    policies,
    now,
  });
  assertReceiptTransition(state, request);
  assertAppliedObservations(request, policies);

  const observationsJson = JSON.stringify(request.observations);
  return withSavepoint(db, () => {
    const receiptWrite = db.prepare(`
      INSERT INTO console_device_policy_receipt
        (organization_id, device_id, binding, generation, site, group_id, edit_version,
         delivery_id, revision, report_sequence, outcome, observations_json, policies_json,
         recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      organization,
      record.id,
      record.binding,
      record.generation,
      record.site,
      record.groupId,
      record.editVersion,
      delivery.deliveryId,
      request.revision,
      request.sequence,
      request.outcome,
      observationsJson,
      contentJson,
      now,
    );
    if (!receiptWrite || receiptWrite.changes !== 1) {
      throw new RequestError(503, 'unavailable');
    }
    const eventWrite = db.prepare(`
      INSERT INTO console_device_policy_event
        (organization_id, device_id, binding, generation, at, event, delivery_id,
         revision, outcome, rule_count, observation_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      organization,
      record.id,
      record.binding,
      record.generation,
      now,
      'device-policy.receipt',
      delivery.deliveryId,
      request.revision,
      request.outcome,
      policies.length,
      request.observations.length,
    );
    if (!eventWrite || eventWrite.changes !== 1) {
      throw new RequestError(503, 'unavailable');
    }
    if (typeof environment.audit === 'function') {
      environment.audit(
        'device-policy.receipt',
        record.id,
        `${request.outcome} revision ${request.revision}`,
      );
    }
    return {
      deliveryId: delivery.deliveryId,
      revision: request.revision,
      outcome: request.outcome,
      recordedAt: now,
    };
  });
}

export function devicePolicy(environment, body, fingerprint) {
  if (!isPlainObject(environment)) {
    throw new RequestError(500, 'invalid-environment');
  }
  const { db, config, registry, now } = environment;
  const organization = organizationId(config);
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RequestError(400, 'invalid-time');
  }
  const request = parseBody(body);
  if (typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new RequestError(403, 'forbidden');
  }
  const record = readPolicyBinding(registry, request.id, request.generation, fingerprint);
  if (request.sequence !== record.sequence) {
    throw new RequestError(
      409,
      request.sequence < record.sequence ? 'stale-sequence' : 'sequence-mismatch',
    );
  }
  ensureSchema(db);
  const context = { ...environment, organization };
  if (request.action === 'pull') return pull(context, request, record);
  return receipt(context, request, record);
}
