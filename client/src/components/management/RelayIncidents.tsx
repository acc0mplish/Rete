import { useCallback, useId, useLayoutEffect, useMemo, useState } from "react";
import type { Inventory, InventoryError, ScopeRevision } from "./contracts.ts";
import {
  projectIncidentDeliveries,
  type IncidentDeliveryObservation,
} from "../../../management/incidentDelivery.ts";
import { IncidentDelivery } from "./IncidentDelivery.tsx";
import { useLoad } from "./useLoad.ts";
import "./relayIncidents.css";

type ReportAccessError = (error: InventoryError) => void;
export type IncidentDeliveryScope = {
  readonly scopeRevision: ScopeRevision;
  readonly authorityKey: string | null;
  readonly observations: readonly IncidentDeliveryObservation[];
};
type IncidentProps = {
  read: NonNullable<Inventory["getRelayIncidents"]>;
  scopeRevision: ScopeRevision;
  onAccessError: ReportAccessError;
  deliveries?: IncidentDeliveryScope;
};

export function useRelayIncidentAccessError(
  accessSession: object, blocked: boolean, backgroundCheck: boolean, report: ReportAccessError,
): ReportAccessError {
  const delivery = useMemo<{ pending: InventoryError | null; receive: ReportAccessError | null }>(
    () => ({ pending: null, receive: null }), [accessSession],
  );
  useLayoutEffect(() => {
    if (backgroundCheck) {
      // Wait for the shell to confirm the same session before forwarding an access error.
      delivery.receive = error => {
        if (delivery.pending?.status === 401 && error.status === 403) return;
        delivery.pending = error;
      };
    } else {
      const pending = delivery.pending;
      delivery.pending = null;
      delivery.receive = blocked ? null : report;
      if (!blocked && pending) report(pending);
    }
    return () => { delivery.receive = null; };
  }, [delivery, blocked, backgroundCheck, report]);
  return useCallback(error => delivery.receive?.(error), [delivery]);
}

const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const formatCount = new Intl.NumberFormat("ko-KR");
const counts = [
  ["affected", "영향 대수"],
  ["failed", "최신 실패"],
  ["confirming", "정상 확인 중"],
  ["unknown", "미관측"],
  ["outage", "수집 장애"],
  ["suspended", "수신 정지"],
] as const;

function IncidentTime({ value }: { value: string }) {
  return <time dateTime={value}>{formatTime.format(new Date(value))} KST</time>;
}

function IncidentDeliveries({ deliveries }: { deliveries: IncidentDeliveryScope }) {
  const visible = projectIncidentDeliveries(deliveries.authorityKey, deliveries.observations);
  if (visible.length === 0) {
    return <section className="relay-incident-deliveries" data-testid="relay-incident-deliveries">
      <h3>기기 장애 통지 이력</h3>
      <p role="status">현재 권한 범위에서 표시할 장애 통지 기록이 없습니다.</p>
    </section>;
  }
  return <section className="relay-incident-deliveries" data-testid="relay-incident-deliveries">
    <h3>기기 장애 통지 이력</h3>
    <p>사건의 처리·복구 상태와 알림 전달·재시도 결과를 분리해 표시합니다. 현재 권한 범위에서 확인된 사건만 표시합니다.</p>
    {visible.map(({ incidentId }) => {
      const observation = deliveries.observations.find(item => item.incidentId === incidentId);
      return <IncidentDelivery key={incidentId} locale="ko" authorityKey={deliveries.authorityKey}
        incidentId={incidentId} read={observation?.read ?? null} />;
    })}
  </section>;
}

function OpenIncidents({ read, scopeRevision, onAccessError, deliveries }: IncidentProps) {
  const [version, setVersion] = useState(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const response = await read({ scopeRevision, signal });
    const result = response.ok && response.data.scopeRevision !== scopeRevision
      ? { ok: false, error: { status: 403, code: "forbidden" } } as const
      : response;
    // Closing cancels the display update, but the shell still needs same-session access errors.
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
    return result;
  }, [read, scopeRevision, onAccessError]);
  const state = useLoad(String(version), load);
  const loading = state.kind === "loading" || (state.kind === "ready" && state.refreshing);

  return <div className="relay-incident-content">
    <p>선택한 사업장과 관계없이 모든 허용 사업장의 활성 등록 기기 중 중계 실패 뒤 정상 보고 근거가 부족한 기기를 집계합니다.</p>
    <p>실패 뒤 정상 보고를 연속 2회 이상 수신하고 첫 정상 보고부터 최신 정상 보고까지의 간격이 30초 이상 5분 미만이면 해당 기기를 복구 대기 목록에서 제외합니다.</p>
    <p>데이터 누락, 수신 정지 또는 수집 장애가 발생하면 보고의 연속성이 끊깁니다. 대기 목록에서 제외되어도 실제 장애가 해소됐다고 단정할 수 없습니다.</p>
    <button type="button" className="org-button" data-testid="relay-incident-refresh"
      onClick={() => setVersion(value => value + 1)}>
      {state.kind === "error" ? "다시 시도" : "다시 조회"}
    </button>
    {loading && <p role="status">중계 복구 대기 현황을 불러오는 중입니다.</p>}
    {state.kind === "error" && <p role="alert">중계 복구 대기 현황을 불러올 수 없습니다.</p>}
    {state.kind === "ready" && !state.refreshing && <>
      <p>조회 기준 시각 <IncidentTime value={state.data.asOf} /></p>
      {state.data.items.length === 0
        ? <p role="status">집계 범위에 복구 대기 중인 기기가 없습니다.</p>
        : <ul className="relay-incident-rows">
          {state.data.items.map(item => <li key={item.pool} data-testid="relay-incident-row">
            <h3>중계 번호 {item.pool}</h3>
            <dl>
              {counts.map(([status, label]) => <div key={status}>
                <dt>{label}</dt>
                <dd data-testid={`relay-incident-${status}`}>{formatCount.format(item[status])}대</dd>
              </div>)}
              <div><dt>마지막 실패 시각</dt><dd><IncidentTime value={item.lastFailureAt} /></dd></div>
            </dl>
          </li>)}
        </ul>}
    </>}
    {deliveries?.scopeRevision === scopeRevision && state.kind === "ready" && !loading
      && state.data.scopeRevision === scopeRevision
      && <IncidentDeliveries deliveries={deliveries} />}
  </div>;
}

export function RelayIncidents(props: IncidentProps) {
  const [open, setOpen] = useState(false);
  const id = useId();

  return <section className="org-card relay-incidents" aria-labelledby={`${id}-title`}>
    <header className="org-card__head">
      <h2 id={`${id}-title`} className="org-card__title">중계 복구 대기</h2>
      <button type="button" className="org-button" data-testid="relay-incident-toggle" aria-expanded={open}
        aria-controls={id} onClick={() => setOpen(value => !value)}>
        {open ? "중계 복구 대기 닫기" : "중계 복구 대기 열기"}
      </button>
    </header>
    <div id={id} hidden={!open}>{open && <OpenIncidents {...props} />}</div>
  </section>;
}
