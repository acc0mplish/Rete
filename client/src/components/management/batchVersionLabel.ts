import type { BatchWatchPage } from "./contracts.ts";

export function batchVersionLabel(
  row: NonNullable<BatchWatchPage["versions"]>[number],
): string {
  if (row.baselineSequence == null) {
    return "개별 확인 제외";
  }
  if (row.latest == null) {
    return "최신 보고 없음";
  }
  if (row.baseline == null) {
    return "기준 보고 없음";
  }
  if (row.latest.sequence === row.baseline.sequence) {
    return "새 보고 없음";
  }
  if (row.latest.os !== row.baseline.os) {
    return "OS 변경";
  }
  if (row.latest.version !== row.baseline.version) {
    return "버전 변경";
  }
  return "버전 동일";
}
