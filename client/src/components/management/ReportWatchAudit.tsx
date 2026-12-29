import { useId, useState } from "react";
import type { ReportWatch } from "./contracts.ts";
import { useImeForm } from "./useImeForm.ts";
import { useReportWatchAudit, type ReportWatchAuditReader } from "./useReportWatchAudit.ts";
import "./reportWatchAudit.css";

const states = {
  waiting: "대기 시작",
  received: "수신",
  cancelled: "취소",
  expired: "만료",
  interrupted: "중단",
} satisfies Record<ReportWatch["state"], string>;
const actors = { self: "본인", admin: "다른 관리자", system: "시스템" };

interface Props extends ReportWatchAuditReader {
  readonly onReload: () => void;
}

function AuditList({ onReload, ...reader }: Props) {
  const imeForm = useImeForm();
  const audit = useReportWatchAudit(reader);
  const { filters, failure, page, pageNumber } = audit;
  const expired = failure?.code === "cursor-expired";

  return <div className="report-watch-audit-list">
    <form className="report-watch-audit-filters" {...imeForm} onSubmit={event => {
      event.preventDefault();
      audit.first();
    }}>
      <label>
        작업 ID
        <input type="search" data-testid="watch-audit-operation" value={filters.operationId}
          onChange={event => audit.edit({ ...filters, operationId: event.currentTarget.value })}
          maxLength={36} pattern="[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}" />
      </label>
      <label>
        기록 유형
        <select data-testid="watch-audit-state" value={filters.state ?? ""}
          onChange={event => audit.edit({ ...filters, state: (event.currentTarget.value || null) as typeof filters.state })}>
          <option value="">전체</option>
          {Object.entries(states).map(([state, label]) => <option key={state} value={state}>{label}</option>)}
        </select>
      </label>
      <div className="report-watch-audit-actions">
        <button type="submit" className="org-button" data-testid="watch-audit-apply">적용</button>
        <button type="button" className="org-button" data-testid="watch-audit-reset" onClick={audit.reset}>초기화</button>
      </div>
    </form>

    {audit.detailChanged ? <div role="alert">
      <p>기기 상세가 변경되었습니다. 상세를 새로고침해 주세요.</p>
      <button type="button" className="org-button" onClick={onReload}>상세 새로고침</button>
    </div> : failure ? <div role="alert">
      <p>{expired ? "이력 페이지가 만료되었습니다." : "보고 확인 이력을 조회할 수 없습니다."}</p>
      <button type="button" className="org-button" data-testid="watch-audit-first" onClick={audit.first}>
        {expired ? "첫 페이지로 돌아가기" : "다시 조회"}
      </button>
    </div> : <p role="status">
      {page ? `총 ${page.total}건 · ${pageNumber}페이지`
        : audit.applied ? "보고 확인 이력을 불러오는 중입니다." : "변경한 조건을 적용해 주세요."}
      {page?.total === 0 && " · 조건에 맞는 기록이 없습니다."}
    </p>}

    {page && page.items.length > 0 && <ul className="report-watch-audit-rows">
      {page.items.map(item => <li key={`${item.operationId}:${item.state}`} data-testid="watch-audit-row">
        <strong>{states[item.state]}</strong>
        <span>작업 ID {item.operationId}</span>
        <span>기록 시각 <time dateTime={item.recordedAt}>{item.recordedAt}</time></span>
        <span>변경 주체 {actors[item.actor]}</span>
        {item.sequence !== null && <span>보고 순번 {item.sequence}</span>}
      </li>)}
    </ul>}

    <nav className="report-watch-audit-actions" aria-label="보고 확인 이력 페이지">
      <button type="button" className="org-button" data-testid="watch-audit-prev"
        aria-disabled={!page || pageNumber === 1} onClick={audit.previous}>이전</button>
      <button type="button" className="org-button" data-testid="watch-audit-next"
        aria-disabled={!page?.nextCursor} onClick={audit.next}>다음</button>
    </nav>
  </div>;
}

export function ReportWatchAudit(props: Props) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <section className="org-card report-watch-audit" aria-label="보고 확인 이력">
    <button type="button" className="org-button" data-testid="watch-audit-toggle"
      aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>보고 확인 이력</button>
    <div id={id} hidden={!open}>
      {open && <AuditList {...props} />}
    </div>
  </section>;
}
