import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createSupportApi, SupportAccessError, type SupportPreviewRow } from "../../../management/supportApi.ts";
import { SupportTermination } from "./SupportTermination.tsx";

export function SupportDashboard({ scopeRevision, sessionRevision }: {
  scopeRevision: string;
  sessionRevision: string;
}) {
  const api = useMemo(() => createSupportApi(scopeRevision, sessionRevision), [scopeRevision, sessionRevision]);
  const request = useRef<AbortController | null>(null);
  const [rows, setRows] = useState<SupportPreviewRow[] | null>(null);
  const [target, setTarget] = useState<SupportPreviewRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"access" | "unavailable" | null>(null);
  useLayoutEffect(() => () => {
    request.current?.abort();
    request.current = null;
  }, [api]);

  async function update(stop?: SupportPreviewRow) {
    if (request.current || error === "access") return;
    const controller = new AbortController();
    request.current = controller;
    setTarget(null);
    setRows(null);
    setError(null);
    setBusy(true);
    try {
      const items = await (stop ? api.stop(stop, controller.signal) : api.list(controller.signal));
      if (!controller.signal.aborted) setRows(items);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof SupportAccessError ? "access" : "unavailable");
    } finally {
      if (request.current === controller) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  return <section className="mgmt-support-termination" aria-label="합성 지원 세션" data-testid="support-dashboard">
    <button type="button" disabled={busy || error === "access"} data-testid="support-list"
      onClick={() => void update()}>합성 지원 세션 조회</button>
    {busy && <p role="status">지원 세션 확인 중</p>}
    {error && <p role="alert">{error === "access"
      ? "지원 세션 접근 권한을 다시 확인하세요."
      : "지원 세션 상태를 확인할 수 없습니다. 다시 조회하세요."}</p>}
    <SupportTermination rows={rows} language="ko" renderAction={row => {
      const item = rows?.find(candidate => candidate.id === row.id);
      if (!item?.canStop) return null;
      return target === item ? <div className="mgmt-support-termination__actions">
        <button type="button" data-testid="support-stop-confirm" onClick={() => void update(item)}>종료 요청 확인</button>
        <button type="button" onClick={() => setTarget(null)}>취소</button>
      </div> : <button type="button" data-testid="support-stop" onClick={() => setTarget(item)}>종료 요청</button>;
    }} />
  </section>;
}
