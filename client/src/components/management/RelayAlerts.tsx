import { useCallback, useId, useState } from "react";
import type { Inventory, InventoryError, ManagementSession, ScopeRevision } from "./contracts.ts";
import { RelayIncidents } from "./RelayIncidents.tsx";
import { RelayNotices } from "./RelayNotices.tsx";
import { ServiceAuditSummary } from "./ServiceAuditSummary.tsx";
import { useLoad } from "./useLoad.ts";
import "./relayAlerts.css";

type ServiceProps = {
  inventory: Inventory;
  session: ManagementSession;
  onAccessError: (error: InventoryError) => void;
};
type ReadAlerts = NonNullable<Inventory["getRelayAlerts"]>;

const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const formatCount = new Intl.NumberFormat("ko-KR");

function AlertTime({ value }: { value: string }) {
  return <time dateTime={value}>{formatTime.format(new Date(value))} KST</time>;
}

function OpenAlerts({ read, scopeRevision, onAccessError }: {
  read: ReadAlerts;
  scopeRevision: ScopeRevision;
  onAccessError: ServiceProps["onAccessError"];
}) {
  const [version, setVersion] = useState(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const response = await read({ scopeRevision, signal });
    const result = response.ok && response.data.scopeRevision !== scopeRevision
      ? { ok: false, error: { status: 403, code: "forbidden" } } as const
      : response;
    // The shell checks session scope even after useLoad cancels the request.
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    return result;
  }, [read, scopeRevision, onAccessError]);
  const state = useLoad(String(version), load);
  const loading = state.kind === "loading" || (state.kind === "ready" && state.refreshing);

  return (
    <div className="relay-alert-content">
      <p>현재 선택한 사업장과 관계없이 모든 허용 사업장을 집계합니다.</p>
      <p>최근 5분 동안 수신한 최신 단말 보고를 기준으로 합니다. 실패 보고만 집계하며, 실제 장애를 확정하거나 목록에서 사라진 중계의 복구를 판정하지 않습니다.</p>
      <button type="button" className="org-button" data-testid="relay-alert-refresh"
        onClick={() => setVersion(value => value + 1)}>
        {state.kind === "error" ? "다시 시도" : "다시 조회"}
      </button>
      {loading && <p role="status">중계 실패 현황을 불러오는 중입니다.</p>}
      {state.kind === "error" && <p role="alert">중계 실패 현황을 불러올 수 없습니다.</p>}
      {state.kind === "ready" && !state.refreshing && <>
        <p>집계 기준 시각 <AlertTime value={state.data.asOf} /></p>
        {state.data.items.length === 0
          ? <p role="status">집계 범위에 해당하는 중계 실패 보고가 없습니다.</p>
          : <ul className="relay-alert-rows">
            {state.data.items.map(({ pool, affected, lastAt }) => (
              <li key={pool} className="relay-alert-row" data-testid="relay-alert-row">
                <h3>중계 번호 {pool}</h3>
                <dl>
                  <div><dt>영향 대수</dt><dd>{formatCount.format(affected)}대</dd></div>
                  <div><dt>최신 실패 수신 시각</dt><dd><AlertTime value={lastAt} /></dd></div>
                </dl>
              </li>
            ))}
          </ul>}
      </>}
    </div>
  );
}

function RelayAlerts({ read, session, onAccessError }: Omit<ServiceProps, "inventory"> & { read: ReadAlerts }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="org-card relay-alerts" aria-labelledby={`${id}-title`}>
      <header className="org-card__head">
        <h2 id={`${id}-title`} className="org-card__title">중계 실패 현황</h2>
        <button type="button" className="org-button" data-testid="relay-alert-toggle" aria-expanded={open}
          aria-controls={id} onClick={() => setOpen(value => !value)}>
          {open ? "중계 현황 닫기" : "중계 현황 열기"}
        </button>
      </header>
      <div id={id} hidden={!open}>
        {open && <OpenAlerts read={read} scopeRevision={session.scopeRevision} onAccessError={onAccessError} />}
      </div>
    </section>
  );
}

export function ServiceOperations({ sessionKey, refreshVersion, onRelayIncidentAccessError, ...props }: ServiceProps & {
  sessionKey: string | null;
  refreshVersion: number;
  onRelayIncidentAccessError: ServiceProps["onAccessError"];
}) {
  const { inventory, session, onAccessError } = props;
  if (session.principal.role !== "admin" || !session.permissions.organization) return null;

  const { getRelayOwners, assignRelayOwner } = inventory;
  const owners = typeof getRelayOwners === "function" && typeof assignRelayOwner === "function"
    ? { read: getRelayOwners, assign: assignRelayOwner } : undefined;

  return <div className="relay-alert-service-cards">
    {inventory.getServiceAuditSummary &&
      <ServiceAuditSummary key={JSON.stringify([sessionKey, refreshVersion])} {...props} />}
    {inventory.getRelayAlerts &&
      <RelayAlerts key={JSON.stringify(["RelayAlerts", sessionKey, refreshVersion])}
        read={inventory.getRelayAlerts} session={session} onAccessError={onAccessError} />}
    {inventory.getRelayIncidents &&
      <RelayIncidents key={sessionKey} read={inventory.getRelayIncidents}
        scopeRevision={session.scopeRevision} onAccessError={onRelayIncidentAccessError} />}
    {inventory.getRelayNotices && inventory.getRelayNoticeDevices && inventory.ackRelayNotice &&
      <RelayNotices key={JSON.stringify(["RelayNotices", sessionKey])}
        read={inventory.getRelayNotices} readDevices={inventory.getRelayNoticeDevices}
        acknowledge={inventory.ackRelayNotice} owners={owners} listVersion={refreshVersion} session={session} onAccessError={onRelayIncidentAccessError} />}
  </div>;
}
