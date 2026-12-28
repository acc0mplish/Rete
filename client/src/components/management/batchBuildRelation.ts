import type { BatchWatchItem } from "./contracts.ts";

export function batchBuildRelation(
  item: BatchWatchItem,
  lastSequence: number | null,
): string {
  if (lastSequence === null) return "미보고";
  if (item.state !== "received" || item.sequence === null) {
    return "원작업 수신 없음";
  }
  if (!Number.isSafeInteger(item.sequence) || item.sequence <= 0 ||
      !Number.isSafeInteger(lastSequence) || lastSequence <= 0) {
    return "비교 불가";
  }
  if (item.sequence === lastSequence) return "원작업과 동일 순번";
  if (lastSequence > item.sequence) return "후속 보고";
  return "비교 불가";
}
