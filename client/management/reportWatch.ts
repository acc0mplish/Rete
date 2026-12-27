import type { DeviceId, ReportWatchCommand, ReportWatchView } from "../src/components/management/contracts.ts";

const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VIEW_FIELDS = ["id", "generation", "revision", "watch"];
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

export function validReportWatch(
  value: unknown, id: DeviceId, command: ReportWatchCommand | null,
): value is ReportWatchView {
  if (!exactRecord(value, VIEW_FIELDS) || value.id !== id ||
      !positiveInteger(value.generation) || !validReportWatchRevision(value.revision)) return false;
  const { watch } = value;
  if (watch === null) return command === null;
  if (!exactRecord(watch, WATCH_FIELDS) || !validReportWatchOperationId(watch.operationId) ||
      typeof watch.canCancel !== "boolean") return false;
  if (command !== null && (value.revision !== command.revision || watch.operationId !== command.operationId ||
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
