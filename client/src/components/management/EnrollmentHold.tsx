import { useId, useLayoutEffect, useRef, useState } from "react";
import { EnrollmentHoldConfirm, EnrollmentHoldCounts } from "./EnrollmentHoldConfirm.tsx";
import { EnrollmentHoldHistoryPanel, formatEnrollmentHoldTime } from "./EnrollmentHoldHistory.tsx";
import type { EnrollmentHold } from "./enrollmentHoldTypes.ts";
import type { useEnrollmentHold } from "./useEnrollmentHold.ts";
import "./enrollmentHold.css";

export function EnrollmentHoldPanel({
  canChange, sessionRecovery, state, writing, request, toggle, history,
}: ReturnType<typeof useEnrollmentHold>) {
  const headingId = useId();
  const contentId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const loadButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef<"load" | "close" | "action" | null>(null);
  const actionButton = useRef<HTMLButtonElement>(null);
  const [review, setReview] = useState<EnrollmentHold | null>(null);
  const ready = state.kind === "ready" ? state.hold : null;
  const reviewing = canChange && ready !== null && review === ready;
  const open = state.kind !== "closed";
  const busy = state.kind === "loading" || writing;
  useLayoutEffect(() => {
    const target = restoreFocus.current;
    restoreFocus.current = null;
    if (target === "load") loadButton.current?.focus();
    if (target === "close") closeButton.current?.focus();
    if (target === "action") actionButton.current?.focus();
  }, [open, reviewing]);

  return <section className="org-card mgmt-hold" data-testid="enrollment-hold" aria-labelledby={headingId}>
    <h2 id={headingId} className="org-card__title">신규 등록 일시 정지</h2>
    <div className="mgmt-hold__actions">
      <button type="button" className="org-button" aria-controls={contentId}
        ref={loadButton} data-testid="hold-load" disabled={busy} onClick={() => {
          if (!open) {
            restoreFocus.current = "close";
            toggle();
          }
          setReview(null);
          void request();
        }}>{open ? "등록 상태 다시 조회" : "등록 상태 조회"}</button>
      {open && <button type="button" className="org-button" aria-controls={contentId}
        ref={closeButton} data-testid="hold-close" onClick={() => {
          if (!writing) restoreFocus.current = "load";
          setReview(null);
          toggle();
        }}>등록 상태 닫기</button>}
    </div>
    <div id={contentId} hidden={!open}>
      {open && sessionRecovery && <p role="alert">{sessionRecovery}</p>}
      {state.kind === "loading" && <p role="status">등록 상태를 조회하는 중입니다.</p>}
      {writing && <p role="status">등록 상태를 변경하는 중입니다.</p>}
      {state.kind === "error" && <p role="alert">{state.message}</p>}
      {ready && <>
        <p role="status" data-testid="hold-state">
          {ready.paused ? "정지 중" : "등록 가능"}
          {state.kind === "ready" && state.saved && " · 변경을 저장했습니다."}
        </p>
        <p>최근 변경 {ready.changedAt === null ? "변경 이력 없음"
          : <time dateTime={ready.changedAt}>{formatEnrollmentHoldTime(ready.changedAt)}</time>}</p>
        <EnrollmentHoldCounts hold={ready} />
        <p>미사용 시험 코드는 만료될 수 있습니다.</p>
      </>}
      {ready && canChange && <div className="mgmt-hold__actions">
        <button type="button" className="org-button" ref={actionButton}
          data-testid={ready.paused ? "hold-resume" : "hold-pause"}
          onClick={() => setReview(ready)}>{ready.paused ? "등록 재개" : "일시 정지"}</button>
      </div>}
      {history.available && <EnrollmentHoldHistoryPanel {...history} />}
    </div>
    {reviewing && <EnrollmentHoldConfirm action={ready.paused ? "resume" : "pause"} hold={ready}
      onCancel={() => {
        restoreFocus.current = "action";
        setReview(null);
      }} onConfirm={() => {
        restoreFocus.current = "close";
        setReview(null);
        void request({ action: ready.paused ? "resume" : "pause", revision: ready.revision, sequence: ready.sequence });
      }} />}
  </section>;
}
