import { REPORT_STATE_LABELS } from "./contracts.ts";
import type { BatchDeviceDetail, BatchWatchPage, DeviceId } from "./contracts.ts";

export type CurrentStatus = BatchDeviceDetail["status"];
export type StatusFilter = CurrentStatus | "all";

export const statusLabels = {
  ...REPORT_STATE_LABELS,
  suspended: "보고 정지",
  outage: "수집 장애",
} satisfies Record<CurrentStatus, string>;

export function followUpCounts(page: BatchWatchPage): ReadonlyMap<CurrentStatus, number> | null {
  const { asOf, followUp, items } = page;
  if (!asOf || !followUp || followUp.length !== items.length) return null;

  const counts = new Map<CurrentStatus, number>([
    ["normal", 0],
    ["delayed", 0],
    ["long-unreported", 0],
    ["never-reported", 0],
    ["pending", 0],
    ["suspended", 0],
    ["outage", 0],
  ]);
  const seen = new Set<DeviceId>();
  for (const [index, row] of followUp.entries()) {
    if (!row || row.id !== items[index]?.id || seen.has(row.id)) return null;
    const count = counts.get(row.status);
    if (count === undefined) return null;
    seen.add(row.id);
    counts.set(row.status, count + 1);
  }
  return counts;
}

export function statusAdvice(status: CurrentStatus): string {
  switch (status) {
    case "outage":
      return "사업장 수집 장애를 먼저 확인하세요. 이 상태만으로 개별 기기 장애를 단정할 수 없습니다.";
    case "suspended":
      return "해당 기기의 보고 정지 상태를 확인하세요.";
    case "pending":
      return "현재 보고 기준 시각을 확인하세요. 보고 상태 판정이 보류되었습니다.";
    case "delayed":
    case "never-reported":
    case "long-unreported":
      return "개별 기기의 보고 상태를 점검하세요. 이 상태만으로 기기 접속 불가를 단정할 수 없습니다.";
    case "normal":
      return "기준 시각까지 보고를 수신했습니다. 수신 기록만으로 현재 접속 상태를 확인할 수 없습니다.";
  }
}
