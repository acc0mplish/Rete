import { useId, useLayoutEffect, useRef } from "react";
import { EnrollmentHoldCounts } from "./EnrollmentHoldConfirm.tsx";
import type { useEnrollmentHoldHistory } from "./useEnrollmentHoldHistory.ts";

const formatChangedAt = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function formatEnrollmentHoldTime(changedAt: string) {
  return `${formatChangedAt.format(new Date(changedAt))} KST`;
}

export function EnrollmentHoldHistoryPanel({ state, load, close }: ReturnType<typeof useEnrollmentHoldHistory>) {
  const headingId = useId();
  const contentId = useId();
  const loadButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const open = state.kind !== "closed";

  useLayoutEffect(() => {
    if (open) closeButton.current?.focus();
  }, [open]);

  return <section aria-labelledby={headingId}>
    <h3 id={headingId}>등록 변경 이력</h3>
    <p>최근 변경을 최대 20건까지 표시합니다.</p>
    <div className="mgmt-hold__actions">
      <button type="button" className="org-button" ref={loadButton} aria-controls={contentId}
        data-testid="hold-history-load" onClick={() => void load()}>
        {open ? "변경 이력 다시 조회" : "변경 이력 조회"}
      </button>
      {open && <button type="button" className="org-button" ref={closeButton} aria-controls={contentId}
        data-testid="hold-history-close" onClick={() => {
          close();
          loadButton.current?.focus();
        }}>변경 이력 닫기</button>}
    </div>
    <div id={contentId} hidden={!open}>
      {state.kind === "loading" && <p role="status">등록 변경 이력을 조회하는 중입니다.</p>}
      {state.kind === "error" && <p role="alert" data-testid="hold-history-error">{state.message}</p>}
      {state.kind === "ready" && (state.events.length === 0
        ? <p role="status" data-testid="hold-history-empty">등록 변경 이력이 없습니다.</p>
        : <ol role="list" className="mgmt-hold__history">
          {state.events.map(event => <li key={event.sequence} data-testid="hold-history-row">
            <h4>{event.sequence}차 · {event.action === "pause" ? "일시 정지" : "등록 재개"}</h4>
            <time dateTime={event.changedAt}>{formatEnrollmentHoldTime(event.changedAt)}</time>
            <p>변경 직전 집계</p>
            <EnrollmentHoldCounts hold={event} />
          </li>)}
        </ol>)}
    </div>
  </section>;
}
