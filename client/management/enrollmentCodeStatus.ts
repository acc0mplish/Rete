import type { DeviceId, EnrollmentCodeStatus } from "../src/components/management/contracts.ts";
import { enrollmentCodeRequest } from "./enrollmentCode.ts";

const LIFETIME_MS = 600_000;
const FIELDS = [
  "scopeRevision", "id", "organizationId", "siteId", "revision", "verifiedAt",
  "asOf", "state", "issuedAt", "expiresAt", "consumedAt",
];

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

export function validEnrollmentCodeStatus(value: unknown, id: DeviceId): value is EnrollmentCodeStatus {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      Reflect.ownKeys(value).length !== FIELDS.length || !FIELDS.every(field => Object.hasOwn(value, field))) return false;

  const data = value as Record<string, unknown>;
  if (data.id !== id || !nonblank(data.scopeRevision) ||
      !nonblank(data.organizationId) || !nonblank(data.siteId)) return false;
  const proof = enrollmentCodeRequest({ revision: data.revision, verifiedAt: data.verifiedAt });
  if (proof === null) return false;
  const verifiedAt = Date.parse(proof.verifiedAt);
  const asOf = timestamp(data.asOf);
  if (!(verifiedAt <= asOf)) return false;
  if (data.state === "none") return data.issuedAt === null && data.expiresAt === null && data.consumedAt === null;

  const issuedAt = timestamp(data.issuedAt);
  const expiresAt = timestamp(data.expiresAt);
  if (!(verifiedAt <= issuedAt && issuedAt < verifiedAt + LIFETIME_MS && issuedAt <= asOf &&
      expiresAt === issuedAt + LIFETIME_MS)) return false;

  if (data.state === "consumed") {
    const consumedAt = timestamp(data.consumedAt);
    return issuedAt <= consumedAt && consumedAt < expiresAt && consumedAt <= asOf;
  }
  if (data.consumedAt !== null) return false;
  return asOf >= expiresAt ? data.state === "elapsed" : data.state === "pending" || data.state === "inactive";
}
