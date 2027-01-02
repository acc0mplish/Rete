// Bounded projection of durable registry access audits into the console audit log.

export const ACCESS_AUDIT_BATCH_SIZE = 32;
export const ACCESS_AUDIT_FETCH_LIMIT = 33;

const PROJECTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACTOR_KEY = /^[0-9a-f]{64}$/;
const FIELDS = ['id', 'projectionId', 'org', 'actorKey', 'at'];

export const ACCESS_PROJECTION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS console_access_projection (
    id INTEGER PRIMARY KEY NOT NULL,
    org TEXT NOT NULL,
    projection_id TEXT NOT NULL,
    audit_id INTEGER NOT NULL,
    actor_key TEXT NOT NULL,
    at INTEGER NOT NULL,
    UNIQUE (org, projection_id)
  );
`;

export const ACCESS_PROJECTION_SELECT = `
  SELECT audit_id, actor_key, at FROM console_access_projection
  WHERE org = ? AND projection_id = ?
`;

export const ACCESS_PROJECTION_INSERT = `
  INSERT INTO console_access_projection (org, projection_id, audit_id, actor_key, at)
  VALUES (?, ?, ?, ?, ?)
`;

function invalidProjection() {
  return new Error('Invalid pending access audit projection');
}

export function normalizePendingAccessAudits(organizationId, value, limit = ACCESS_AUDIT_FETCH_LIMIT) {
  if (!Array.isArray(value) || value.length > limit) throw invalidProjection();
  return value.map(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw invalidProjection();
    }
    const keys = Object.keys(item);
    if (keys.length !== FIELDS.length || !FIELDS.every(field => Object.hasOwn(item, field))) {
      throw invalidProjection();
    }
    const { id, projectionId, org, actorKey: key, at } = item;
    if (!Number.isSafeInteger(id) || id <= 0) throw invalidProjection();
    if (typeof projectionId !== 'string' || !PROJECTION_ID.test(projectionId)) {
      throw invalidProjection();
    }
    if (org !== organizationId) throw invalidProjection();
    if (typeof key !== 'string' || !ACTOR_KEY.test(key)) throw invalidProjection();
    if (!Number.isSafeInteger(at) || at < 0) throw invalidProjection();
    return { id, projectionId, org, actorKey: key, at };
  });
}
