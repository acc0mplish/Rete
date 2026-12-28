import { useId } from "react";
import { eventOptions, reportOptions, type EventOption, type ReportOption } from "./assetEvidence.ts";
import { eventLabels, reportLabels } from "./assetEvidenceLabels.ts";
import "./assetEvidence.css";

export function AssetEvidenceFilters({ event, report, onEvent, onReport, total, shown }: {
  readonly event: EventOption;
  readonly report: ReportOption;
  readonly onEvent: (value: EventOption) => void;
  readonly onReport: (value: ReportOption) => void;
  readonly total: number;
  readonly shown: number;
}) {
  const reportHintId = useId();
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
      <button type="button" className="org-button" data-testid="asset-batch-reset" onClick={() => {
        onEvent("all");
        onReport("all");
      }}>필터 초기화</button>
      <p role="status" data-testid="asset-batch-visible">
        전체 {total}건 중 {shown}건{shown === 0 && " · 조건에 맞는 기록이 없습니다."}
      </p>
      <p id={reportHintId}>
        개별 보고 조건은 활성 기록에만 적용되며, 정지 상태이거나 수집기에 장애가 있어도 수신 기록이 남아 있을 수 있습니다.
        수신 기록으로 현재 연결 상태, 작업 실행 여부, 교체 후 수신 여부를 확인할 수 없습니다.
      </p>
    </div>
  );
}
