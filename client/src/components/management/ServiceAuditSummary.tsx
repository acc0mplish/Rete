import { useCallback, useId, useState } from "react";
import type {
  Inventory, InventoryError, ManagementSession, ScopeRevision,
  ServiceAuditSummary as Summary, ServiceAuditSummaryItem,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";
import "./serviceAuditSummary.css";

const ACTION_LABELS: Record<ServiceAuditSummaryItem["action"], string> = {
  "inventory:read": "기기 목록 조회",
  "report-watches:read": "보고 작업 조회",
  "policy-evidence:read": "정책 근거 조회",
};
const METRICS = [
  ["ok", "성공"],
  ["denied", "거부"],
  ["invalidQuery", "잘못된 조회 조건"],
  ["cursorExpired", "페이지 만료"],
  ["returnedCount", "반환 행 합계"],
] as const;
const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const formatCount = new Intl.NumberFormat("ko-KR");

const RESULT_LABELS = {
  all: "모든 결과",
  denied: "거부",
  invalidQuery: "잘못된 조회 조건",
  cursorExpired: "페이지 만료",
} as const;
type ResultFilter = keyof typeof RESULT_LABELS;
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

function AuditTime({ value }: { value: string }) {
  return <time dateTime={value}>{formatTime.format(new Date(value))} KST</time>;
}

export function ServiceAuditResults({ summary, filter = "all" }: { summary: Summary; filter?: ResultFilter }) {
  const empty = summary.items.every(row => row.lastAt === null);
  const rows = filter === "all" ? summary.items : summary.items.filter(row => row[filter] > 0);
  return (
    <>
      <p>집계 기간 <AuditTime value={summary.from} /> 초과 ~ <AuditTime value={summary.asOf} /> 이하</p>
      {empty && <p role="status">집계 범위에 해당하는 요청이 없습니다.</p>}
      {!empty && rows.length === 0 && <p role="status">선택한 오류가 발생한 작업이 없습니다.</p>}
      <ul className="service-audit-rows">
        {rows.map(row => (
          <li key={row.action} className="service-audit-row" data-testid="service-audit-row">
            <h3>{ACTION_LABELS[row.action]}</h3>
            <dl>
              {METRICS.map(([metric, label]) => (
                <div key={metric}><dt>{label}</dt><dd>{formatCount.format(row[metric])}</dd></div>
              ))}
              <div><dt>마지막 요청</dt><dd>{row.lastAt ? <AuditTime value={row.lastAt} /> : "없음"}</dd></div>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}

function OpenSummary({ inventory, session, onAccessError }: {
  inventory: AuditInventory;
  session: ManagementSession;
  onAccessError: AccessHandler;
}) {
  const { scopeRevision } = session;
  const [siteId, setSiteId] = useState("");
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
      <p>반환 행 합계는 성공한 조회에서 반환된 행을 중복 포함해 더한 값입니다.</p>
      <div className="service-audit-filters">
        <label>
          집계 사업장
          <select data-testid="service-audit-site" value={siteId} onChange={event => setSiteId(event.currentTarget.value)}>
            <option value="">전체 허용 사업장</option>
            {session.scope.sites.map(({ id, label }) => <option key={id} value={id}>{label} ({id})</option>)}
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
      {state.kind === "ready" && !state.refreshing && <ServiceAuditResults summary={state.data} filter={filter} />}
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
