import { useId } from "react";
import { generationFilters, type GenerationFilter } from "./assetBatchInput.ts";
import { eventOptions, reportOptions, type EventOption, type ReportOption } from "./assetEvidence.ts";
import { eventLabels, reportLabels } from "./assetEvidenceLabels.ts";
import type { ReceiptKind } from "./AssetFirstReceipt.tsx";
import "./assetEvidence.css";

const generationLabels: Record<GenerationFilter, string> = {
  all: "전체",
  match: "일치",
  mismatch: "불일치",
  higher: "등록 세대가 높음",
  lower: "등록 세대가 낮음",
  unknown: "비교 불가",
  omitted: "기대 세대 미입력",
};

const receiptOptions = ["all", "received", "waiting", "unknown", "inactive"] as const;
const receiptLabels: Record<ReceiptKind | "all", string> = {
  all: "전체",
  received: "첫 수신 기록",
  waiting: "첫 보고 대기",
  unknown: "첫 수신 근거 없음",
  inactive: "활성 외",
};

export function AssetEvidenceFilters({
  event, report, generation, receipt, reviewOnly, onEvent, onReport, onGeneration, onReceipt, onReviewOnly,
  onResetHealth, total, shown,
}: {
  readonly event: EventOption;
  readonly report: ReportOption;
  readonly generation: GenerationFilter;
  readonly receipt?: ReceiptKind | "all";
  readonly reviewOnly?: boolean;
  readonly onEvent: (value: EventOption) => void;
  readonly onReport: (value: ReportOption) => void;
  readonly onGeneration: (value: GenerationFilter) => void;
  readonly onReceipt?: (value: ReceiptKind | "all") => void;
  readonly onReviewOnly?: (value: boolean) => void;
  readonly onResetHealth?: () => void;
  readonly total: number;
  readonly shown: number;
}) {
  const reportHintId = useId();
  const generationHintId = useId();
  const reviewHintId = useId();
  const supportsReceiptFilter = receipt !== undefined && onReceipt !== undefined;
  const showReview = supportsReceiptFilter && reviewOnly !== undefined && onReviewOnly !== undefined;
  return (
    <div className="rm-asset-evidence">
      <label>등록 사건
        <select data-testid="asset-batch-event" value={event} onChange={change => {
          const value = change.currentTarget.value;
          const option = eventOptions.find(option => option === value);
          if (option !== undefined) onEvent(option);
        }}>
          {eventOptions.map(option => <option key={option} value={option}>{eventLabels[option]}</option>)}
        </select>
      </label>
      <label>보고 근거
        <select data-testid="asset-batch-report" value={report} aria-describedby={reportHintId} onChange={change => {
          const value = change.currentTarget.value;
          const option = reportOptions.find(option => option === value);
          if (option !== undefined) onReport(option);
        }}>
          {reportOptions.map(option => <option key={option} value={option}>{reportLabels[option]}</option>)}
        </select>
      </label>
      <label>세대 대조
        <select data-testid="asset-batch-generation" value={generation} aria-describedby={generationHintId} onChange={change => {
          const value = change.currentTarget.value;
          const option = generationFilters.find(option => option === value);
          if (option !== undefined) onGeneration(option);
        }}>
          {generationFilters.map(option => <option key={option} value={option}>{generationLabels[option]}</option>)}
        </select>
      </label>
      {supportsReceiptFilter && <label>첫 보고
        <select data-testid="asset-batch-first-filter" value={receipt} onChange={change => {
          const value = change.currentTarget.value;
          const option = receiptOptions.find(option => option === value);
          if (option !== undefined) onReceipt(option);
        }}>
          {receiptOptions.map(option => <option key={option} value={option}>{receiptLabels[option]}</option>)}
        </select>
      </label>}
      {showReview && <label style={{ display: "flex", alignItems: "center" }}>
        <input type="checkbox" data-testid="asset-batch-review" checked={reviewOnly}
          aria-describedby={reviewHintId} style={{ accentColor: "var(--klic-component-block-color-accent)" }}
          onChange={change => onReviewOnly(change.currentTarget.checked)} />
        첫 수신 대조가 필요한 설치본만
      </label>}
      <button type="button" className="org-button" data-testid="asset-batch-reset" onClick={() => {
        onEvent("all");
        onReport("all");
        onGeneration("all");
        onReceipt?.("all");
        onReviewOnly?.(false);
        onResetHealth?.();
      }}>필터 초기화</button>
      <p role="status" data-testid="asset-batch-visible">
        전체 {total}건 중 {shown}건{shown === 0 && " · 조건에 맞는 기록이 없습니다."}
      </p>
      <p id={reportHintId}>
        개별 보고 조건은 활성 기록에만 적용되며, 정지 상태이거나 수집기에 장애가 있어도 수신 기록이 남아 있을 수 있습니다.
        수신 기록으로 현재 연결 상태, 작업 실행 여부, 교체 후 수신 여부를 확인할 수 없습니다.
      </p>
      <p id={generationHintId}>세대 대조로 이전 키 폐기를 확인할 수 없습니다.</p>
      {showReview && <p id={reviewHintId}>선택하면 다른 필터 조건도 함께 적용됩니다.</p>}
    </div>
  );
}
