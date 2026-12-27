import type { DeviceRecord } from "../src/components/management/contracts.ts";

const MAX_REPORT_INTERVAL_MS = 180_000;
const RECOVERY_KEYS = ["phase", "previousAt", "firstAt", "confirmedAt"] as const;

function canonicalTime(value: unknown): number {
  if (typeof value !== "string" || value.length !== 24) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

export function validDetailReportRecovery(device: DeviceRecord & { readonly reportRecovery?: unknown }): boolean {
  const reportRecovery: unknown = device.reportRecovery;
  const { reportControl, reportState, reportSuspended, collectionOutage, lastReportAt } = device;
  if (reportRecovery === undefined) return true;
  if (reportControl?.suspended !== false || reportState !== "normal" ||
      reportSuspended !== undefined || collectionOutage !== null) return false;

  if (reportRecovery === null || typeof reportRecovery !== "object" || Array.isArray(reportRecovery) ||
      Object.keys(reportRecovery).length !== RECOVERY_KEYS.length ||
      !RECOVERY_KEYS.every(key => Object.hasOwn(reportRecovery, key))) return false;

  const { phase, previousAt, firstAt, confirmedAt } = reportRecovery as Record<string, unknown>;
  const first = canonicalTime(firstAt);
  const previous = canonicalTime(previousAt);
  const last = canonicalTime(lastReportAt);
  if (!(first - previous > MAX_REPORT_INTERVAL_MS)) return false;

  if (phase === "observing") return confirmedAt === null && first === last;
  if (phase !== "confirmed") return false;

  const confirmed = canonicalTime(confirmedAt);
  return confirmed >= first && confirmed - first <= MAX_REPORT_INTERVAL_MS && confirmed <= last;
}
