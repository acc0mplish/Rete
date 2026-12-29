import type { DeviceId, EnrollmentCode, EnrollmentCodeRequest } from "../src/components/management/contracts.ts";

export const INVALID_ENROLLMENT_CODE = { status: 400, code: "invalid-enrollment-code" } as const;
export const STALE_ENROLLMENT_CODE = { status: 409, code: "stale-enrollment-code" } as const;
const STALE_SESSION = { status: 409, code: "stale-session" } as const;

const LIFETIME_MS = 600_000;
const REQUEST_FIELDS = ["revision", "verifiedAt"];
const RESPONSE_FIELDS = [...REQUEST_FIELDS, "id", "organizationId", "siteId", "code", "issuedAt", "expiresAt"];
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !UTC_MILLISECONDS.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function fresh(verifiedAt: number, now: number): boolean {
  const elapsed = now - verifiedAt;
  return elapsed >= 0 && elapsed < LIFETIME_MS;
}

export function enrollmentCodeRequest(value: unknown): EnrollmentCodeRequest | null {
  if (!exactRecord(value, REQUEST_FIELDS)) return null;
  const { revision, verifiedAt } = value;
  if (typeof revision !== "string" || revision.length !== 64 || !/^[0-9a-f]{64}$/.test(revision) ||
      typeof verifiedAt !== "string" || !Number.isFinite(timestamp(verifiedAt))) return null;
  return { revision, verifiedAt };
}

export function freshEnrollmentVerification(request: EnrollmentCodeRequest): boolean {
  return fresh(timestamp(request.verifiedAt), Date.now());
}

export function validEnrollmentCode(
  value: unknown, id: DeviceId, request: EnrollmentCodeRequest,
): value is EnrollmentCode {
  if (!exactRecord(value, RESPONSE_FIELDS) || value.id !== id ||
      value.revision !== request.revision || value.verifiedAt !== request.verifiedAt ||
      typeof value.organizationId !== "string" || !value.organizationId.trim() ||
      typeof value.siteId !== "string" || !value.siteId.trim() ||
      typeof value.code !== "string" || value.code.length !== 32 || !/^[0-9a-f]{32}$/.test(value.code)) return false;
  const issuedAt = timestamp(value.issuedAt);
  const expiresAt = timestamp(value.expiresAt);
  const now = Date.now();
  return fresh(timestamp(request.verifiedAt), issuedAt) && issuedAt <= now &&
    expiresAt - issuedAt === LIFETIME_MS && now < expiresAt;
}

export function enrollmentCodeError(status: number, value: unknown) {
  if (!exactRecord(value, ["code"])) return null;
  if (status === 400 && value.code === INVALID_ENROLLMENT_CODE.code) return INVALID_ENROLLMENT_CODE;
  if (status === 409 && value.code === STALE_ENROLLMENT_CODE.code) return STALE_ENROLLMENT_CODE;
  if (status === 409 && value.code === STALE_SESSION.code) return STALE_SESSION;
  return null;
}
