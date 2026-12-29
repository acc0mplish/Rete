import type { AssetReadRow } from "./assetBatchRead.ts";
import { classifyReport, REPORT_STATE_LABELS } from "./contracts.ts";

export type AssetHealth = "normal" | "delayed" | "long-unreported" | "never-reported" |
  "suspended" | "outage" | "pending" | "inactive";

export type ReportAge = "under-hour" | "under-day" | "day-plus";

export const reportAgeLabels: Readonly<Record<ReportAge, string>> = {
  "under-hour": "15분 초과 1시간 미만",
  "under-day": "1시간 이상 24시간 미만",
  "day-plus": "24시간 이상",
};

export const healthLabels: Readonly<Record<AssetHealth, string>> = {
  ...REPORT_STATE_LABELS,
  suspended: "보고 정지",
  outage: "사업장 수집 장애",
  inactive: "비활성 또는 미조회",
};

export function assetHealth({ record, asOf }: AssetReadRow): AssetHealth {
  if (record?.kind !== "active") return "inactive";
  if (record.suspended) return "suspended";
  if (record.collectionOutage) return "outage";

  const snapshotTime = Date.parse(asOf);
  if (!Number.isFinite(snapshotTime)) return "pending";
  if (record.lastReportAt !== null) {
    const receiptTime = Date.parse(record.lastReportAt);
    if (!Number.isFinite(receiptTime) || receiptTime > snapshotTime) return "pending";
  }
  return classifyReport(record.lastReportAt, { kind: "collecting", asOf });
}

export function reportAge(row: AssetReadRow): ReportAge | null {
  const { record, asOf } = row;
  if (record?.kind !== "active" || record.lastReportAt === null || assetHealth(row) !== "long-unreported") {
    return null;
  }

  const ageMs = Date.parse(asOf) - Date.parse(record.lastReportAt);
  if (ageMs < 3_600_000) return "under-hour";
  if (ageMs < 86_400_000) return "under-day";
  return "day-plus";
}

export function reportAgeCounts(rows: readonly AssetReadRow[], site: string): Record<ReportAge, number> {
  const counts: Record<ReportAge, number> = {
    "under-hour": 0,
    "under-day": 0,
    "day-plus": 0,
  };
  for (const row of rows) {
    if (site !== "" && row.record?.siteId !== site) continue;
    const age = reportAge(row);
    if (age !== null) counts[age]++;
  }
  return counts;
}

export function assetHealthCounts(rows: readonly AssetReadRow[], site: string): Record<AssetHealth, number> {
  const counts: Record<AssetHealth, number> = {
    normal: 0,
    delayed: 0,
    "long-unreported": 0,
    "never-reported": 0,
    suspended: 0,
    outage: 0,
    pending: 0,
    inactive: 0,
  };
  for (const row of rows) {
    if (site === "" || row.record?.siteId === site) counts[assetHealth(row)]++;
  }
  return counts;
}
