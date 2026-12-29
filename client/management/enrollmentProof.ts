import type {
  DeviceId, EnrollmentProof, EnrollmentProofCommand,
} from "../src/components/management/contracts.ts";

const RESPONSE_FIELDS = ["id", "organizationId", "siteId", "revision", "state", "nonce", "expiresAt", "verifiedAt"];
const CHALLENGE_FIELDS = ["action", "revision"];
const VERIFY_FIELDS = [...CHALLENGE_FIELDS, "nonce", "publicKey", "signature"];
const HEX_256 = /^[0-9a-f]{64}$/;
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function nonblank(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

function hex256(value: unknown): boolean {
  return typeof value === "string" && value.length === 64 && HEX_256.test(value);
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !UTC_MILLISECONDS.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function enrollmentProofCommand(value: unknown): EnrollmentProofCommand | null {
  if (exactRecord(value, CHALLENGE_FIELDS) && value.action === "challenge" &&
      typeof value.revision === "string" && hex256(value.revision)) {
    return { action: "challenge", revision: value.revision };
  }
  if (!exactRecord(value, VERIFY_FIELDS) || value.action !== "verify") return null;
  const { revision, nonce, publicKey, signature } = value;
  if (typeof revision !== "string" || !hex256(revision) || typeof nonce !== "string" || !hex256(nonce) ||
      typeof publicKey !== "string" || publicKey.length !== 59 ||
      typeof signature !== "string" || signature.length !== 86) return null;
  // Canonical unpadded base64url requires zero unused bits in the final character.
  if (!/^[A-Za-z0-9_-]{58}[AEIMQUYcgkosw048]$/.test(publicKey) ||
      !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(signature)) return null;
  return { action: "verify", revision, nonce, publicKey, signature };
}

export function validEnrollmentProof(
  value: unknown, id: DeviceId, command: EnrollmentProofCommand | null,
): value is EnrollmentProof {
  if (!exactRecord(value, RESPONSE_FIELDS) || value.id !== id ||
      !nonblank(value.organizationId) || !nonblank(value.siteId) || !hex256(value.revision)) return false;
  const { state, nonce, expiresAt, verifiedAt } = value;
  if (command !== null && (value.revision !== command.revision ||
      state !== (command.action === "challenge" ? "pending" : "verified"))) return false;
  if (state === "none") return nonce === null && expiresAt === null && verifiedAt === null;
  if (state === "pending") return hex256(nonce) && validTimestamp(expiresAt) && verifiedAt === null;
  return state === "verified" && nonce === null && expiresAt === null && validTimestamp(verifiedAt);
}

export function enrollmentProofError(status: number, value: unknown) {
  if (!exactRecord(value, ["code"])) return null;
  if (status === 400 && value.code === "invalid-enrollment-proof") {
    return { status, code: value.code } as const;
  }
  if (status === 409 && (value.code === "stale-enrollment-proof" || value.code === "stale-session")) {
    return { status, code: value.code } as const;
  }
  return null;
}
