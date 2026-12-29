import type { DeviceId, EnrollmentReview, EnrollmentReviewCommand } from "../src/components/management/contracts.ts";

const VIEW_FIELDS = ["id", "organizationId", "siteId", "spkiSha256", "revision", "state", "actor", "changedAt"];
const COMMAND_FIELDS = ["action", "revision", "spkiSha256"];
const ACTOR_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEX_256 = /^[0-9a-f]{64}$/;
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function hex256(value: unknown): boolean {
  return typeof value === "string" && HEX_256.test(value);
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" || !UTC_MILLISECONDS.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function validEnrollmentReviewCommand(value: unknown): value is EnrollmentReviewCommand {
  return exactRecord(value, COMMAND_FIELDS) &&
    (value.action === "approve" || value.action === "revoke") &&
    hex256(value.revision) && hex256(value.spkiSha256);
}

export function validEnrollmentReview(
  value: unknown, id: DeviceId, command: EnrollmentReviewCommand | null,
): value is EnrollmentReview {
  if (!exactRecord(value, VIEW_FIELDS) || value.id !== id ||
      !nonblank(value.organizationId) || !nonblank(value.siteId) ||
      !hex256(value.spkiSha256) || !hex256(value.revision)) return false;
  const { state, actor, changedAt } = value;
  if (command !== null &&
      (value.spkiSha256 !== command.spkiSha256 || value.revision === command.revision ||
        state !== (command.action === "approve" ? "approved" : "revoked"))) {
    return false;
  }
  if (state === "pending") return actor === null && changedAt === null;
  return (state === "approved" || state === "revoked") &&
    typeof actor === "string" && ACTOR_ID.test(actor) && validTimestamp(changedAt);
}

export function enrollmentReviewError(status: number, value: unknown) {
  if (!exactRecord(value, ["code"])) return null;
  if (status === 400 && value.code === "invalid-enrollment-review") {
    return { status, code: value.code } as const;
  }
  if (status === 409 && (value.code === "stale-enrollment-review" || value.code === "stale-session")) {
    return { status, code: value.code } as const;
  }
  return null;
}
