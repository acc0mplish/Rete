import type { BatchDeviceDetail, BatchWatchItem } from "../src/components/management/contracts.ts";
import { validReportWatchOperationId } from "./reportWatch.ts";

const ITEM_FIELDS = ["id", "generation", "state", "watchId", "finishedAt", "sequence"];
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

export function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

export function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validItem(item: unknown, startedAt: number): item is BatchWatchItem {
  if (!exactRecord(item, ITEM_FIELDS) || typeof item.id !== "string" || !ID.test(item.id) ||
      !positiveInteger(item.generation)) return false;
  if (item.state === "suspended" || item.state === "busy") {
    return item.watchId === null && item.finishedAt === null && item.sequence === null;
  }
  if (!validReportWatchOperationId(item.watchId)) return false;
  if (item.state === "waiting") return item.finishedAt === null && item.sequence === null;
  const finishedAt = timestamp(item.finishedAt);
  const expiresAt = startedAt + 900_000;
  if (item.state === "expired") return finishedAt === expiresAt && item.sequence === null;
  if (!(finishedAt >= startedAt && finishedAt < expiresAt)) return false;
  if (item.state === "received") return positiveInteger(item.sequence);
  return (item.state === "cancelled" || item.state === "interrupted") && item.sequence === null;
}

function reportStatus(age: number): BatchDeviceDetail["status"] {
  if (age < 0) return "pending";
  if (age <= 180_000) return "normal";
  if (age <= 900_000) return "delayed";
  return "long-unreported";
}

export function validBatchReport(
  item: BatchWatchItem, asOf: number, { status, lastReportAt, lastSequence }: Record<string, unknown>,
): boolean {
  const reportTime = timestamp(lastReportAt);
  if (lastReportAt === null ? lastSequence !== null :
    !Number.isFinite(reportTime) || !positiveInteger(lastSequence)) return false;
  if (item.state === "received" &&
      (item.sequence === null || !positiveInteger(lastSequence) || lastSequence < item.sequence ||
        (lastSequence === item.sequence && lastReportAt !== item.finishedAt))) return false;

  return status === "suspended" || status === "outage" ||
    status === (lastReportAt === null ? "never-reported" : reportStatus(asOf - reportTime));
}
