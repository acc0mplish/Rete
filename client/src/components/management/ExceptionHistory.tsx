import { useId } from "react";
import { exceptionActions } from "./exceptionActions.ts";
import { exceptionReasons, exceptionRetries } from "./exceptionLabels.ts";
import type { ExceptionHistoryState } from "./useOnboardingQueue.ts";
import "./exceptionHistory.css";

const seoulTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "long", timeStyle: "medium", hourCycle: "h23", timeZone: "Asia/Seoul",
});
const unknown = "미확인/비공개";

export function ExceptionHistory({ state, read, close }: {
  readonly state: ExceptionHistoryState;
  readonly read: () => void;
  readonly close: () => void;
}) {
  const contentId = useId();
  const open = state.kind !== "closed";

  return <section className="rm-exception-history" aria-label="등록 예외 변경 이력">
    <button className="org-button" type="button" data-testid="exception-history-toggle"
      aria-expanded={open} aria-controls={contentId} onClick={open ? close : read}>
      {open ? "변경 이력 접기" : "변경 이력 조회"}
    </button>
    <div id={contentId} hidden={!open}>
      {state.kind === "loading" && <p role="status">변경 이력을 조회하는 중입니다.</p>}
      {state.kind === "unavailable" && <p role="alert">변경 이력을 조회하지 못했습니다. 등록 예외 상세를 갱신한 뒤 다시 조회해 주세요.</p>}
      {state.kind === "denied" && <p role="alert">변경 이력을 조회할 권한이 없습니다.</p>}
      {state.kind === "mismatch" && <p role="alert">등록 예외 상세를 갱신한 뒤 이력을 다시 조회해 주세요.</p>}
      {state.kind === "ready" && <>
        {state.data.events.length === 0 ? <p role="status">변경 이력이 없습니다.</p> :
          <ol>
            {state.data.events.map((event, index) => <li key={index} data-testid="exception-history-row">
              <strong>{exceptionActions[event.action]}</strong>{" "}
              <time dateTime={event.recordedAt}>{seoulTime.format(new Date(event.recordedAt))} KST</time>
              <dl>
                <dt>등록 장애 사유</dt><dd>{exceptionReasons[event.reason]}</dd>
                <dt>재시도 준비 상태</dt><dd>{exceptionRetries[event.retry]}</dd>
                <dt>변경자</dt><dd>{event.actorId ?? (event.action === "invalidate" ? "시스템" : unknown)}</dd>
                <dt>이전 담당자</dt><dd>{event.previousOwnerId ?? unknown}</dd>
              </dl>
            </li>)}
          </ol>}
        {state.data.hasMore && <p data-testid="exception-history-more">최근 20건을 표시합니다. 이전 변경 이력이 더 있습니다.</p>}
      </>}
    </div>
  </section>;
}
