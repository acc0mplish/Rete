import { useCallback, useId, useState } from "react";
import type {
  Inventory, InventoryError, ManagementSession, ScopeRevision,
} from "./contracts.ts";
import { ACTION_LABELS, RESULT_LABELS, ServiceAuditResults } from "./ServiceAuditResults.tsx";
import type { ActionFilter, ResultFilter } from "./ServiceAuditResults.tsx";
import { useLoad } from "./useLoad.ts";
import "./serviceAuditSummary.css";

export { ServiceAuditResults } from "./ServiceAuditResults.tsx";

type AuditInventory = Pick<Inventory, "getServiceAuditSummary">;
type AccessHandler = (error: InventoryError) => void;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export async function loadServiceAuditSummary(
  inventory: AuditInventory,
  scopeRevision: ScopeRevision,
  signal: AbortSignal,
  onAccessError: AccessHandler,
  siteId?: string,
) {
  const response = await inventory.getServiceAuditSummary?.({
    scopeRevision, signal, ...(siteId !== undefined && { siteId }),
  });
  if (response === undefined) return unavailable;
  const result = response.ok && response.data.scopeRevision !== scopeRevision
    ? { ok: false, error: { status: 403, code: "forbidden" } } as const
    : response;
  // Let the shell scope late authorization failures to their originating session.
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
  if (result.ok && result.data.siteId !== siteId) return unavailable;
  return result;
}

function OpenSummary({ inventory, session, onAccessError }: {
  inventory: AuditInventory;
  session: ManagementSession;
  onAccessError: AccessHandler;
}) {
  const { scopeRevision } = session;
  const [siteId, setSiteId] = useState("");
  const [action, setAction] = useState<ActionFilter>("all");
  const [filter, setFilter] = useState<ResultFilter>("all");
  const [version, setVersion] = useState(0);
  const load = useCallback((signal: AbortSignal) =>
    loadServiceAuditSummary(inventory, scopeRevision, signal, onAccessError, siteId || undefined),
  [inventory, scopeRevision, onAccessError, siteId]);
  const state = useLoad(JSON.stringify([scopeRevision, siteId, version]), load);
  const loading = state.kind === "loading" || (state.kind === "ready" && state.refreshing);

  return (
    <div className="service-audit-content">
      <p>최근 24시간 동안 전체 허용 사업장 또는 선택한 사업장 한 곳의 서비스 조회를 집계합니다. 범위 밖 사업장과 미식별 요청은 거부 집계에서도 제외됩니다.</p>
      <p>서비스 조회 감사만 포함합니다. 반환 행 합계는 성공한 조회에서 반환된 행을 중복 포함해 더한 값입니다.</p>
      <div className="service-audit-filters">
        <label>
          집계 사업장
          <select data-testid="service-audit-site" value={siteId} onChange={event => setSiteId(event.currentTarget.value)}>
            <option value="">전체 허용 사업장</option>
            {session.scope.sites.map(({ id, label }) => <option key={id} value={id}>{label} ({id})</option>)}
          </select>
        </label>
        <label>
          작업 유형
          <select data-testid="service-audit-action" value={action}
            onChange={event => setAction(event.currentTarget.value as ActionFilter)}>
            <option value="all">전체 작업 유형</option>
            {Object.entries(ACTION_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>
          작업 결과 필터
          <select data-testid="service-audit-result" value={filter}
            onChange={event => setFilter(event.currentTarget.value as ResultFilter)}>
            {Object.entries(RESULT_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      </div>
      <button type="button" className="org-button" data-testid="service-audit-refresh"
        onClick={() => setVersion(value => value + 1)}>
        {state.kind === "error" ? "다시 시도" : "다시 조회"}
      </button>
      {loading && <p role="status">서비스 조회 현황을 불러오는 중입니다.</p>}
      {state.kind === "error" && <p role="alert">서비스 조회 현황을 불러올 수 없습니다.</p>}
      {state.kind === "ready" && !state.refreshing && <ServiceAuditResults summary={state.data} filter={filter} action={action} />}
    </div>
  );
}

export function ServiceAuditSummary({ inventory, session, onAccessError }: {
  inventory: AuditInventory;
  session: ManagementSession;
  onAccessError: AccessHandler;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (session.principal.role !== "admin" || !session.permissions.organization || !inventory.getServiceAuditSummary) return null;

  return (
    <section className="org-card service-audit-summary" aria-labelledby={`${id}-title`}>
      <header className="org-card__head">
        <h2 id={`${id}-title`} className="org-card__title">서비스 조회 현황</h2>
        <button type="button" className="org-button" data-testid="service-audit-toggle" aria-expanded={open}
          aria-controls={id} onClick={() => setOpen(value => !value)}>
          {open ? "현황 닫기" : "현황 열기"}
        </button>
      </header>
      <div id={id} hidden={!open}>
        {open && <OpenSummary inventory={inventory} session={session} onAccessError={onAccessError} />}
      </div>
    </section>
  );
}
