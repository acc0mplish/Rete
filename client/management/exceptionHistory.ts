import type {
  DeviceId, EnrollmentExceptionEvent, EnrollmentExceptionHistory,
} from "../src/components/management/contracts.ts";

const HISTORY_FIELDS = ["scopeRevision", "id", "siteId", "revision", "hasMore", "events"];
const EVENT_FIELDS = ["action", "recordedAt", "reason", "retry", "actorId", "previousOwnerId"];
const REASONS = new Set<EnrollmentExceptionEvent["reason"]>(["identity", "approval", "network", "installation", "other"]);
const RETRIES = new Set<EnrollmentExceptionEvent["retry"]>(["blocked", "ready", "scheduled"]);
const EVENT_LIMIT = 20;
const ADMIN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function validAdminId(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && ADMIN_ID.test(value));
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function validEvent(value: unknown): value is EnrollmentExceptionEvent {
  if (!exactRecord(value, EVENT_FIELDS)) return false;
  const { action, recordedAt, reason, retry, actorId, previousOwnerId } = value;
  if (!validTimestamp(recordedAt) || !REASONS.has(reason as EnrollmentExceptionEvent["reason"]) ||
      !RETRIES.has(retry as EnrollmentExceptionEvent["retry"]) ||
      !validAdminId(actorId) || !validAdminId(previousOwnerId)) return false;

  // Redacted IDs can hide either party to a takeover or clear.
  switch (action) {
    case "save": return previousOwnerId === null || previousOwnerId === actorId;
    case "takeover": return actorId === null || previousOwnerId === null || previousOwnerId !== actorId;
    case "clear": return true;
    case "invalidate": return actorId === null;
    default: return false;
  }
}

export function validEnrollmentExceptionHistory(value: unknown, id: DeviceId): value is EnrollmentExceptionHistory {
  if (!exactRecord(value, HISTORY_FIELDS)) return false;
  const { scopeRevision, siteId, revision, hasMore, events } = value;
  return value.id === id &&
    typeof scopeRevision === "string" && scopeRevision !== "" && scopeRevision === scopeRevision.trim() &&
    typeof siteId === "string" && siteId.trim() !== "" &&
    typeof revision === "string" && /^[0-9a-f]{64}$/.test(revision) &&
    typeof hasMore === "boolean" && Array.isArray(events) &&
    events.length <= EVENT_LIMIT && (!hasMore || events.length === EVENT_LIMIT) &&
    Array.from(events).every(validEvent);
}
