import type { DeviceId, EnrollmentException, EnrollmentExceptionCommand } from "../src/components/management/contracts.ts";

const COMMAND_FIELDS = ["revision", "reason", "retry"];
const RESPONSE_FIELDS = [...COMMAND_FIELDS, "scopeRevision", "id", "siteId", "ownerId", "changedAt"];
const REASONS = new Set<unknown>(["identity", "approval", "network", "installation", "other"]);
const RETRIES = new Set<unknown>(["blocked", "ready", "scheduled"]);

export const INVALID_ENROLLMENT_EXCEPTION = { status: 400, code: "invalid-enrollment-exception" } as const;
const STALE_ENROLLMENT_EXCEPTION = { status: 409, code: "stale-enrollment-exception" } as const;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validRevision(value: unknown): boolean {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function validEnrollmentExceptionCommand(value: unknown): value is EnrollmentExceptionCommand {
  return exactRecord(value, COMMAND_FIELDS) && validRevision(value.revision) &&
    ((value.reason === null && value.retry === null) || (REASONS.has(value.reason) && RETRIES.has(value.retry)));
}

export function validEnrollmentException(
  value: unknown, id: DeviceId, command: EnrollmentExceptionCommand | null,
): value is EnrollmentException {
  if (!exactRecord(value, RESPONSE_FIELDS) || value.id !== id || !nonempty(value.scopeRevision) ||
      !nonempty(value.siteId) || !validRevision(value.revision)) return false;
  if (command !== null && (value.revision === command.revision ||
      value.reason !== command.reason || value.retry !== command.retry)) return false;
  if (value.reason === null && value.retry === null) return value.ownerId === null && value.changedAt === null;
  return REASONS.has(value.reason) && RETRIES.has(value.retry) &&
    nonempty(value.ownerId) && /^[A-Za-z0-9_-]{1,64}$/.test(value.ownerId) && validTimestamp(value.changedAt);
}

export function enrollmentExceptionError(status: number, value: unknown) {
  if (!exactRecord(value, ["code"])) return null;
  if (status === 400 && value.code === INVALID_ENROLLMENT_EXCEPTION.code) return INVALID_ENROLLMENT_EXCEPTION;
  if (status === 409 && value.code === STALE_ENROLLMENT_EXCEPTION.code) return STALE_ENROLLMENT_EXCEPTION;
  return null;
}
