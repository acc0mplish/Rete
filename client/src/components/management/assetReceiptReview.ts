import { receiptKind } from "./AssetFirstReceipt.tsx";
import { compareAssetGeneration } from "./assetBatchInput.ts";
import type { AssetReadRow } from "./assetBatchRead.ts";

export function receiptReviewReason({ record, expected }: AssetReadRow): string | null {
  if (record === null) return "조회 기록 없음";
  if (record.kind === "planned") return "설치 예정";
  if (record.kind === "retired") return "퇴역";

  const comparison = compareAssetGeneration(record, expected);
  if (comparison === "omitted") return "기대 세대 미입력";
  if (comparison !== "match") return "등록 세대 불일치";

  const receipt = receiptKind(record);
  if (receipt === "received") return null;
  if (receipt === "waiting") return "첫 보고 대기";
  return "첫 수신 근거 없음";
}
