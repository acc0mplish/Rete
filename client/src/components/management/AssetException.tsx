import { useId, useLayoutEffect, useRef, useState } from "react";
import { canReadAssetException, exceptionDelta, readAssetException } from "./assetException.ts";
import type { AssetExceptionProps } from "./assetException.ts";
import type { EnrollmentException, InventoryResult } from "./contracts.ts";
import { exceptionReasons, exceptionRetries } from "./exceptionLabels.ts";
import "./enrollmentException.css";

const deltaLabels = {
  set: "등록 예외 설정됨",
  cleared: "등록 예외 해제됨",
  same: "표시 항목 변경 없음",
} as const;

export function AssetExceptionDetails({ data, previous }: {
  data: EnrollmentException;
  previous?: EnrollmentException | undefined;
}) {
  const delta = exceptionDelta(previous, data);
  return (
    <div data-testid="asset-exception-details">
      {data.ownerId === null ? <p>등록 예외 미설정</p> : <dl>
        <dt>담당자 ID</dt><dd>{data.ownerId}</dd>
        <dt>등록 장애 사유</dt><dd>{data.reason && exceptionReasons[data.reason]}</dd>
        <dt>재시도 준비 상태</dt><dd>{data.retry && exceptionRetries[data.retry]}</dd>
        <dt>변경 시각</dt>
        <dd>{data.changedAt && <time dateTime={data.changedAt}>{data.changedAt} (UTC)</time>}</dd>
      </dl>}
      {previous && delta && (
        <div data-testid="asset-exception-delta" className="rm-asset-exception-delta" role="status">
          <p>직전 조회 대비</p>
          {delta.kind === "changed" ? (
            <ul>
              {delta.ownerChanged && <li>담당자 변경</li>}
              {delta.reasonChanged && previous.reason && data.reason && (
                <li>등록 장애 사유 {exceptionReasons[previous.reason]} → {exceptionReasons[data.reason]}</li>
              )}
              {delta.retryChanged && previous.retry && data.retry && (
                <li>재시도 준비 상태 {exceptionRetries[previous.retry]} → {exceptionRetries[data.retry]}</li>
              )}
              {delta.timeChanged && <li>변경 시각 갱신</li>}
            </ul>
          ) : <p>{deltaLabels[delta.kind]}</p>}
          <p>실제 재시도 여부나 중간 변경은 확인할 수 없습니다.</p>
        </div>
      )}
      <p>조회 전용입니다. 실제 재시도는 실행되지 않습니다.</p>
    </div>
  );
}

type State = "closed" | "loading" | (InventoryResult<EnrollmentException> & {
  previous?: EnrollmentException | undefined;
});

function AssetExceptionPanel(props: AssetExceptionProps) {
  const panelId = useId();
  const [state, setState] = useState<State>("closed");
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  function close() {
    pending.current?.abort();
    pending.current = null;
    setState("closed");
  }

  async function load() {
    if (pending.current) return;
    const previous = typeof state !== "string" && state.ok ? state.data : undefined;
    const controller = new AbortController();
    pending.current = controller;
    setState("loading");
    const result = await readAssetException(props, controller.signal);
    if (controller.signal.aborted) return;
    pending.current = null;
    setState(result?.ok ? { ...result, previous } : result ?? "closed");
  }

  const open = state !== "closed";
  return (
    <div className="rm-enrollment-exception">
      <button className="org-button" type="button" data-testid="asset-exception-toggle"
        aria-expanded={open} aria-controls={panelId} onClick={open ? close : () => void load()}>
        {open ? "등록 예외 접기" : "등록 예외 확인"}
      </button>
      <div id={panelId} hidden={!open}>
        {state === "loading" && <p role="status">등록 예외를 확인하는 중입니다.</p>}
        {typeof state !== "string" && (state.ok ? <AssetExceptionDetails data={state.data} previous={state.previous} />
          : <p role="alert">{state.error.status === 404
            ? "설치 예정 기기를 찾을 수 없습니다. 설치본을 다시 대조해 주세요."
            : "등록 예외를 조회할 수 없습니다."}</p>)}
        {open && <button className="org-button" type="button" data-testid="asset-exception-refresh"
          disabled={state === "loading"} onClick={() => void load()}>
          등록 예외 갱신
        </button>}
      </div>
    </div>
  );
}

export function AssetException(props: AssetExceptionProps) {
  if (!canReadAssetException(props)) return null;
  const { id, record, session } = props;
  const key = JSON.stringify([
    session.organization.id, session.principal.id, session.scopeRevision, id, record?.siteId,
  ]);
  return <AssetExceptionPanel key={key} {...props} />;
}
