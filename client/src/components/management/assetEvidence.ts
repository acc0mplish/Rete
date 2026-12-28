import type { AssetRecord } from "./contracts";

export const eventOptions = ["all", "registered", "baseline", "moved", "replaced", "reactivated", "retired", "planned", "missing"] as const;
export const reportOptions = ["all", "received", "none", "suspended", "outage", "future"] as const;

export type EventOption = (typeof eventOptions)[number];
export type ReportOption = (typeof reportOptions)[number];

export function afterSnapshot(value: string, asOf: string): boolean {
  return Date.parse(value) > Date.parse(asOf);
}

export function matchesAssetEvidence(
  record: AssetRecord | null,
  asOf: string,
  event: EventOption,
  report: ReportOption,
): boolean {
  const recordEvent = record?.kind === "active" ? record.event : (record?.kind ?? "missing");
  if (event !== "all" && event !== recordEvent) return false;
  if (report === "all") return true;
  if (record?.kind !== "active") return false;

  switch (report) {
    case "received": return record.lastReportAt !== null;
    case "none": return record.lastReportAt === null;
    case "suspended": return record.suspended;
    case "outage": return record.collectionOutage;
    case "future": return record.lastReportAt !== null && afterSnapshot(record.lastReportAt, asOf);
  }
}
