import { receiptKind } from "./AssetFirstReceipt.tsx";
import { compareAssetGeneration } from "./assetBatchInput.ts";
import type { AssetReadRow } from "./assetBatchRead.ts";
import { receiptReviewReason } from "./assetReceiptReview.ts";

export function AssetReceiptSummary({ rows }: { rows: readonly AssetReadRow[] }) {
  const counts = { inactive: 0, unmatched: 0, received: 0, waiting: 0, unknown: 0 };
  let reviewCount = 0;
  for (const row of rows) {
    if (receiptReviewReason(row) !== null) reviewCount++;
    const { record, expected } = row;
    const receipt = receiptKind(record);
    if (receipt === "inactive") {
      counts.inactive++;
    } else if (compareAssetGeneration(record, expected) !== "match") {
      counts.unmatched++;
    } else {
      counts[receipt]++;
    }
  }

  return (
    <div data-testid="asset-batch-receipt-summary">
      <p>첫 수신 대조 · 전체 {rows.length}대</p>
      <p data-testid="asset-batch-review-count">확인 필요 {reviewCount}대</p>
      <dl>
        <dt>활성 외</dt><dd>{counts.inactive}대</dd>
        <dt>활성 · 기대 세대 불일치 또는 미입력</dt><dd>{counts.unmatched}대</dd>
        <dt>세대 일치 · 첫 수신 기록</dt><dd>{counts.received}대</dd>
        <dt>세대 일치 · 첫 보고 대기</dt><dd>{counts.waiting}대</dd>
        <dt>세대 일치 · 첫 수신 근거 없음</dt><dd>{counts.unknown}대</dd>
      </dl>
      <p>첫 수신 기록은 과거의 수신 근거입니다. 현재 상태나 30분 내 등록 성공 여부는 이 기록으로 판단할 수 없습니다.</p>
    </div>
  );
}
