const DELIVERY_TTL_MS = 5 * 60 * 1000;
const MAX_REVISION = Number.MAX_SAFE_INTEGER;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BINDING_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const GROUP_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const EDIT_VERSION_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OBSERVATION_KEYS = ['id', 'version', 'local', 'effective'];
const OUTCOMES = new Set(['received', 'rejected', 'applied']);
const LOCAL_DECISIONS = new Set(['allow', 'deny']);
const EFFECTIVE_DECISIONS = new Set(['deny', 'approval_required', 'allow']);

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

function validUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function validOrganization(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 64;
}

function validRecord(record) {
  return isPlainObject(record) &&
    validId(record.id) &&
    validSite(record.site) &&
    validCounter(record.generation, 1) &&
    validBinding(record.binding) &&
    validCounter(record.sequence, 0) &&
    validGroupId(record.groupId) &&
    validEditVersion(record.editVersion);
}

function expectedPolicies(policies) {
  if (!Array.isArray(policies)) return null;
  const expected = new Map();
  for (const policy of policies) {
    if (!isPlainObject(policy) ||
        typeof policy.id !== 'string' ||
        policy.id.length < 1 ||
        policy.id.length > 128 ||
        expected.has(policy.id) ||
        !validCounter(policy.version, 1)) {
      return null;
    }
    expected.set(policy.id, policy.version);
  }
  return expected;
}

function isPolicyContentJson(value) {
  if (typeof value !== 'string') return false;
  try {
    return Array.isArray(JSON.parse(value));
  } catch {
    return false;
  }
}

function validDeliveryRow(row) {
  if (!isPlainObject(row)) return false;
  if (!validUuid(row.deliveryId)) return false;
  if (!validCounter(row.revision, 1)) return false;
  if (!validCounter(row.generation, 1)) return false;
  if (!validSite(row.site)) return false;
  if (!validGroupId(row.groupId)) return false;
  if (!validEditVersion(row.editVersion)) return false;
  if (!isPolicyContentJson(row.contentJson)) return false;
  if (!validCounter(row.issuedAt, 0)) return false;
  if (!validCounter(row.expiresAt, 0)) return false;
  if (row.expiresAt <= row.issuedAt) return false;
  if (row.expiresAt - row.issuedAt > DELIVERY_TTL_MS) return false;
  return true;
}

function validObservations(observationsJson, outcome, expected) {
  if (typeof observationsJson !== 'string') return false;
  let observations;
  try {
    observations = JSON.parse(observationsJson);
  } catch {
    return false;
  }
  if (!Array.isArray(observations)) return false;
  if (outcome !== 'applied') return observations.length === 0;
  if (observations.length !== expected.size) return false;
  const seen = new Set();
  for (const observation of observations) {
    if (!hasExactKeys(observation, OBSERVATION_KEYS)) return false;
    if (typeof observation.id !== 'string' ||
        observation.id.length < 1 ||
        observation.id.length > 128 ||
        seen.has(observation.id) ||
        !validCounter(observation.version, 1) ||
        !LOCAL_DECISIONS.has(observation.local) ||
        !EFFECTIVE_DECISIONS.has(observation.effective) ||
        (observation.local === 'deny' && observation.effective !== 'deny')) {
      return false;
    }
    if (expected.get(observation.id) !== observation.version) return false;
    seen.add(observation.id);
  }
  return true;
}

function validReceiptRow(row, {
  record,
  delivery,
  contentJson,
  expected,
  now,
  previousSequence,
  previousRecordedAt,
}) {
  if (!isPlainObject(row)) return false;
  if (typeof row.outcome !== 'string' || !OUTCOMES.has(row.outcome)) return false;
  if (row.deliveryId !== delivery.deliveryId) return false;
  if (!validCounter(row.revision, 1) || row.revision !== delivery.revision) return false;
  if (row.generation !== record.generation) return false;
  if (row.site !== record.site) return false;
  if (!validGroupId(row.groupId) || row.groupId !== record.groupId) return false;
  if (row.editVersion !== record.editVersion) return false;
  if (!validCounter(row.reportSequence, 1) || row.reportSequence > record.sequence) {
    return false;
  }
  if (previousSequence !== null && row.reportSequence < previousSequence) return false;
  if (previousSequence !== null &&
      previousRecordedAt !== null &&
      row.recordedAt < previousRecordedAt) {
    return false;
  }
  if (typeof row.policiesJson !== 'string' || row.policiesJson !== contentJson) return false;
  if (!validObservations(row.observationsJson, row.outcome, expected)) return false;
  if (!validCounter(row.recordedAt, 0)) return false;
  if (row.recordedAt < delivery.issuedAt || row.recordedAt > now) return false;
  return true;
}

/**
 * Purely reads the persisted delivery and acknowledgement state for a binding.
 * Returns one of 'pending', 'received', 'applied', 'rejected', or 'unverified'.
 */
export function readPolicyDeliveryState({ db, organization, record, policies, now } = {}) {
  if (!db || typeof db.prepare !== 'function') return 'unverified';
  if (!validOrganization(organization)) return 'unverified';
  if (!validRecord(record)) return 'unverified';
  if (!validCounter(now, 0)) return 'unverified';

  const expected = expectedPolicies(policies);
  if (!expected) return 'unverified';

  let contentJson;
  try {
    contentJson = JSON.stringify(policies);
  } catch {
    return 'unverified';
  }

  let delivery;
  try {
    delivery = db.prepare(`
      SELECT delivery_id AS deliveryId, revision, generation, site, group_id AS groupId,
             edit_version AS editVersion, content_json AS contentJson,
             issued_at AS issuedAt, expires_at AS expiresAt
      FROM console_device_policy_delivery
      WHERE organization_id = ? AND device_id = ? AND binding = ?
    `).get(organization, record.id, record.binding);
  } catch {
    return 'unverified';
  }

  if (delivery === undefined) return 'pending';
  if (!validDeliveryRow(delivery)) return 'unverified';

  if (delivery.generation !== record.generation ||
      delivery.site !== record.site ||
      delivery.groupId !== record.groupId ||
      delivery.editVersion !== record.editVersion ||
      delivery.contentJson !== contentJson) {
    return 'pending';
  }
  if (now < delivery.issuedAt || now >= delivery.expiresAt) return 'pending';

  let rows;
  try {
    rows = db.prepare(`
      SELECT outcome, generation, site, group_id AS groupId, edit_version AS editVersion,
             delivery_id AS deliveryId, revision, report_sequence AS reportSequence,
             observations_json AS observationsJson, policies_json AS policiesJson,
             recorded_at AS recordedAt
      FROM console_device_policy_receipt
      WHERE organization_id = ? AND device_id = ? AND binding = ? AND delivery_id = ?
      ORDER BY sequence_id ASC
    `).all(organization, record.id, record.binding, delivery.deliveryId);
  } catch {
    return 'unverified';
  }
  if (!Array.isArray(rows)) return 'unverified';

  let previousSequence = null;
  let previousRecordedAt = null;
  for (const row of rows) {
    if (!validReceiptRow(row, {
      record,
      delivery,
      contentJson,
      expected,
      now,
      previousSequence,
      previousRecordedAt,
    })) {
      return 'unverified';
    }
    previousSequence = row.reportSequence;
    previousRecordedAt = row.recordedAt;
  }

  if (rows.length === 0) return 'pending';
  if (rows[0].outcome !== 'received') return 'unverified';
  if (rows.length === 1) return 'received';
  if (rows.length !== 2) return 'unverified';
  const terminal = rows[1].outcome;
  if (terminal !== 'applied' && terminal !== 'rejected') return 'unverified';
  return terminal;
}
