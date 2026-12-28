import { validTimestamp } from "../../../management/groupHealth.ts";
import type { AssetReadRow } from "./assetBatchRead.ts";

const WINDOW_MS = 1_800_000;
const MIN_TIMESTAMP = Date.parse("0000-01-01T00:00:00.000Z");
const MAX_TIMESTAMP = Date.parse("9999-12-31T23:59:59.999Z");

export function parseRolloutStart(value: string): number | null {
  const timestamp = value.trim();
  if (!validTimestamp(timestamp)) return null;
  const start = Date.parse(timestamp);
  return start + WINDOW_MS <= MAX_TIMESTAMP ? start : null;
}

export type RolloutResult = "within" | "late" | "before" | "unknown";
export type RolloutFilter = RolloutResult | "all" | "review";

export function matchesRollout(result: RolloutResult | null, filter: RolloutFilter): boolean {
  if (result === null || filter === "all") return true;
  return filter === "review" ? result !== "within" : result === filter;
}

export function rolloutAssessment(
  { record, expected, asOf }: AssetReadRow, start: number,
): { result: RolloutResult; reason: string | null } {
  const end = start + WINDOW_MS;
  if (!Number.isSafeInteger(start) || start < MIN_TIMESTAMP || end > MAX_TIMESTAMP) {
    return { result: "unknown", reason: "작업 시간 범위 오류" };
  }
  if (!record) return { result: "unknown", reason: "등록 기록 없음" };
  if (record.kind === "planned") return { result: "unknown", reason: "설치 예정" };
  if (record.kind === "retired") return { result: "unknown", reason: "퇴역" };
  if (record.event !== "registered") return { result: "unknown", reason: "최초 등록 이벤트 아님" };

  const { generation, firstReceipt, recordedAt, lastReportAt } = record;
  if (expected === null) return { result: "unknown", reason: "기대 세대 미입력" };
  if (!Number.isSafeInteger(generation) || generation <= 0 || expected !== generation) {
    return { result: "unknown", reason: "기대 세대 불일치" };
  }
  if (!firstReceipt) {
    const reason = firstReceipt === null && lastReportAt === null ? "첫 보고 대기" : "첫 수신 근거 없음";
    return { result: "unknown", reason };
  }
  if (firstReceipt.generation !== generation) {
    return { result: "unknown", reason: "첫 수신 세대 오류" };
  }
  if (!Number.isSafeInteger(firstReceipt.sequence) || firstReceipt.sequence <= 0) {
    return { result: "unknown", reason: "첫 수신 순번 오류" };
  }

  const { receivedAt } = firstReceipt;
  if (!validTimestamp(recordedAt) || !validTimestamp(receivedAt) ||
    !validTimestamp(lastReportAt) || !validTimestamp(asOf)) {
    return { result: "unknown", reason: "등록·수신·조회 시각 오류" };
  }

  const registered = Date.parse(recordedAt);
  const received = Date.parse(receivedAt);
  const reported = Date.parse(lastReportAt);
  if (registered > received || received > reported || reported > Date.parse(asOf)) {
    return { result: "unknown", reason: "등록·수신·조회 시각 순서 오류" };
  }
  if (registered < start) return { result: "before", reason: "작업 시작 전 등록" };
  if (registered > end) return { result: "late", reason: "등록 기한 초과" };
  if (received > end) return { result: "late", reason: "첫 수신 기한 초과" };
  return { result: "within", reason: null };
}

export function rolloutResult(row: AssetReadRow, start: number): RolloutResult {
  return rolloutAssessment(row, start).result;
}
