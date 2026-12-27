import type { DeviceId, ReportWatch, ReportWatchCommand, ReportWatchView } from "../src/components/management/contracts.ts";

const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VIEW_FIELDS = ["id", "generation", "revision", "watch"];
const ATTEMPT_VIEW_FIELDS = [...VIEW_FIELDS, "attempts", "asOf"];
const ATTEMPT_FIELDS = ["attempt", "state", "sequence", "claimedAt", "startedAt", "expiresAt"];
const WATCH_FIELDS = ["operationId", "state", "startedAt", "expiresAt", "finishedAt", "sequence", "canCancel"];

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function positiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validReportWatchRevision(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && /^[0-9a-f]{64}$/.test(value);
}

export function validReportWatchOperationId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && OPERATION_ID.test(value);
}

function validWatch(watch: unknown, revision: string, command: ReportWatchCommand | null): watch is ReportWatch | null {
  if (watch === null) return command === null;
  if (!exactRecord(watch, WATCH_FIELDS) || !validReportWatchOperationId(watch.operationId) ||
      typeof watch.canCancel !== "boolean") return false;
  if (command !== null && (revision !== command.revision || watch.operationId !== command.operationId ||
      (command.action === "cancel" && watch.state !== "cancelled") ||
      (watch.state === "waiting" && !watch.canCancel))) return false;

  const started = timestamp(watch.startedAt);
  const expires = timestamp(watch.expiresAt);
  if (expires !== started + 900_000) return false;
  if (watch.state === "waiting") return watch.finishedAt === null && watch.sequence === null;
  if (watch.canCancel) return false;
  const finished = timestamp(watch.finishedAt);
  switch (watch.state) {
    case "expired": return finished === expires && watch.sequence === null;
    case "received": return finished >= started && finished < expires && positiveInteger(watch.sequence);
    case "cancelled":
    case "interrupted": return finished >= started && finished < expires && watch.sequence === null;
    default: return false;
  }
}

export function validAttempts(
  attempts: unknown, asOf: unknown,
  watch: Pick<ReportWatch, "state" | "startedAt" | "expiresAt" | "finishedAt" | "sequence"> | null,
): boolean {
  const now = timestamp(asOf);
  if (!Number.isFinite(now) || !Array.isArray(attempts) || attempts.length > 3) return false;
  if (watch === null) return attempts.length === 0;

  const watchStart = timestamp(watch.startedAt);
  const watchEnd = timestamp(watch.expiresAt);
  if (watch.state === "waiting" && (now < watchStart || now >= watchEnd)) return false;
  const finished = timestamp(watch.finishedAt);
  let earliestClaim = watchStart;
  for (let index = 0; index < attempts.length; index++) {
    const row: unknown = attempts[index];
    if (!exactRecord(row, ATTEMPT_FIELDS) || row.attempt !== index + 1 ||
        !positiveInteger(row.sequence) || (index < attempts.length - 1 && row.state !== "expired")) return false;

    const claimed = timestamp(row.claimedAt);
    const expires = timestamp(row.expiresAt);
    if (!(claimed >= earliestClaim && claimed < watchEnd) ||
        expires !== Math.min(claimed + 60_000, watchEnd)) return false;
    earliestClaim = expires;

    const started = timestamp(row.startedAt);
    const validStart = started >= claimed && started < expires;
    const active = watch.state === "waiting" && now >= claimed && now < expires;
    switch (row.state) {
      case "leased":
        if (!active || row.startedAt !== null) return false;
        break;
      case "started":
        if (!active || !validStart || started > now) return false;
        break;
      case "expired":
        if (row.startedAt !== null) return false;
        if (watch.state === "waiting" && index === attempts.length - 1 && now < expires) return false;
        break;
      case "closed":
        if (watch.state === "waiting" || row.startedAt !== null) return false;
        break;
      case "checking":
        if (row.startedAt !== null && !validStart) return false;
        break;
      case "received":
        if (watch.state !== "received" || row.sequence !== watch.sequence ||
            !validStart || finished < started || finished >= expires) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

export function validReportWatch(
  value: unknown, id: DeviceId, command: ReportWatchCommand | null, includeAttempts = false,
): value is ReportWatchView {
  if (includeAttempts && command !== null) return false;
  if (!exactRecord(value, includeAttempts ? ATTEMPT_VIEW_FIELDS : VIEW_FIELDS) || value.id !== id ||
      !positiveInteger(value.generation) || !validReportWatchRevision(value.revision) ||
      !validWatch(value.watch, value.revision, command)) return false;
  return !includeAttempts || validAttempts(value.attempts, value.asOf, value.watch);
}
