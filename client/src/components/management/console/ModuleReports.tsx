import { useEffect, useMemo, useRef, useState } from "react";
import { clientQuery, DEFAULT_PAGE_SIZE, type ClientPage, type Inventory, type LiveInventoryRequest, type ManagementSession } from "../contracts.ts";
import { IconInfo, IconLayers, IconRefresh, IconSearch, IconServer, IconShield, IconTerminal, IconWarn } from "../../Icons.tsx";
import { ModuleCatalog } from "./ModuleCatalog.tsx";
import "./moduleReports.css";

type FeatureId = "terminal" | "clipboard.text-image" | "core.host";
type FeatureStatus = "available" | "not-included" | "policy-blocked" | "permission-required" | "not-applicable" | "unknown";
type Failure = { kind: "forbidden" | "scope" | "invalid" | "error"; status?: number };
type Report = { counts: Record<FeatureStatus, number>; asOf: string; collection: ClientPage["collection"] };
type Props = { session: ManagementSession; inventory: Inventory<LiveInventoryRequest>; ko: boolean; onRefresh: () => void };

const FEATURES: readonly { id: FeatureId; en: string; ko: string }[] = [
  { id: "terminal", en: "Terminal", ko: "터미널" },
  { id: "clipboard.text-image", en: "Clipboard text & image", ko: "클립보드 텍스트·이미지" },
  { id: "core.host", en: "Core host", ko: "코어 호스트" },
];
const STATUSES: readonly FeatureStatus[] = ["available", "not-included", "policy-blocked", "permission-required", "not-applicable", "unknown"];
const STATUS_LABELS: Record<FeatureStatus, { en: string; ko: string }> = {
  available: { en: "Available", ko: "사용 가능" }, "not-included": { en: "Not included", ko: "미포함" },
  "policy-blocked": { en: "Policy blocked", ko: "정책 차단" }, "permission-required": { en: "Permission required", ko: "권한 필요" },
  "not-applicable": { en: "Not applicable", ko: "해당 없음" }, unknown: { en: "Unknown", ko: "알 수 없음" },
};
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const readCounts = (page: ClientPage): Record<FeatureStatus, number> | null => {
  const raw: unknown = page.featureCounts;
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!source) return null;
  const counts = {} as Record<FeatureStatus, number>;
  for (const status of STATUSES) {
    if (!Object.prototype.hasOwnProperty.call(source, status) || !isCount(source[status])) return null;
    counts[status] = source[status];
  }
  return counts;
};
const failureText = (failure: Failure, ko: boolean): string => {
  switch (failure.kind) {
    case "forbidden": return ko ? "기능 리포트를 사용할 수 없습니다." : "Feature reports are unavailable.";
    case "scope": return ko ? "보고 범위가 변경되었습니다. 새로고침 후 다시 시도하세요." : "Report scope changed. Refresh, then try again.";
    case "invalid": return ko ? "기능별 집계를 사용할 수 없습니다." : "Feature counts are unavailable.";
    default: return failure.status ? (ko ? `리포트를 불러오지 못했습니다 (${failure.status}).` : `Could not load the report (${failure.status}).`) : (ko ? "리포트를 불러오지 못했습니다." : "Could not load the report.");
  }
};
const formatTime = (value: string, ko: boolean) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
};

export function ModuleReports({ session, inventory, ko, onRefresh }: Props) {
  const [reportsOpen, setReportsOpen] = useState(true);
  const [query, setQuery] = useState(""); const [selected, setSelected] = useState<FeatureId | null>(null);
  const [report, setReport] = useState<Report | null>(null); const [failure, setFailure] = useState<Failure | null>(null);
  const [loading, setLoading] = useState(false); const [nonce, setNonce] = useState(0);
  const inventoryRef = useRef(inventory); inventoryRef.current = inventory;
  const onRefreshRef = useRef(onRefresh); onRefreshRef.current = onRefresh;
  const canView = session.permissions.organization && session.permissions.clients, scopeRevision = session.scopeRevision;
  const visible = useMemo(() => { const term = query.trim().toLocaleLowerCase(); return term ? FEATURES.filter((f) => `${f.en} ${f.ko} ${f.id}`.toLocaleLowerCase().includes(term)) : FEATURES; }, [query]);
  const selectedFeature = FEATURES.find((feature) => feature.id === selected) ?? null;
  useEffect(() => {
    if (!canView || !selected) { setLoading(false); setFailure(null); setReport(null); return; }
    const controller = new AbortController(), api = inventoryRef.current, feature = selected; let active = true;
    setLoading(true); setFailure(null); setReport(null);
    void (async () => {
      try {
        const result = await api.listClients(clientQuery({ q: "", site: null, group: null, os: null, status: null, sort: { by: "name", direction: "asc" }, feature }, null, DEFAULT_PAGE_SIZE), { scopeRevision, signal: controller.signal });
        if (!active || controller.signal.aborted) return;
        if (!result.ok) {
          const { status } = result.error;
          const kind: Failure["kind"] = status === 401 || status === 403 ? "forbidden" : "error";
          setFailure({ kind, status });
          if (status === 401 || status === 403) { onRefreshRef.current(); return; }
          return;
        }
        if (result.data.scopeRevision !== scopeRevision) { setFailure({ kind: "scope" }); onRefreshRef.current(); return; }
        const counts = readCounts(result.data);
        if (!counts) { setFailure({ kind: "invalid" }); return; }
        setReport({ counts, asOf: result.data.asOf, collection: result.data.collection });
      } catch {
        if (active && !controller.signal.aborted) setFailure({ kind: "error" });
      } finally { if (active) setLoading(false); }
    })();
    return () => { active = false; controller.abort(); };
  }, [selected, canView, scopeRevision, nonce]);
  const choose = (id: FeatureId) => {
    if (id === selected) return;
    setSelected(id); setReport(null); setFailure(null); setLoading(true);
  };
  const retry = () => { setFailure(null); setLoading(true); setNonce((value) => value + 1); };
  return (
    <div className="rc-mod-page">
      <ModuleCatalog key={scopeRevision} ko={ko} />
      <details
        className="rc-mod-reports-details"
        open={reportsOpen}
        onToggle={(event) => setReportsOpen(event.currentTarget.open)}
      >
        <summary className="rc-mod-reports-summary">
          <span className="rc-mod-reports-summary-title">
            <span className="rc-mod-reports-caret" aria-hidden="true">▸</span>
            <IconLayers size={18} />
            {ko ? "현재 장치 기능 리포트" : "Current device feature reports"}
          </span>
          <span className="rc-mod-reports-meta">{ko ? `${FEATURES.length}개 기능` : `${FEATURES.length} features`}</span>
        </summary>
        <section className="rc-mod">
      <header className="rc-mod-head">
        <div>
          <h2 className="rc-mod-title"><IconLayers size={18} />{ko ? "기능 리포트" : "Feature reports"}</h2>
          <p className="rc-mod-sub">{ko ? "관리자용 · 보고된 기능 상태만 표시" : "Administrator view · reported feature status only"}</p>
        </div>
        <button type="button" className="rc-mod-refresh" onClick={selected ? retry : onRefresh}><IconRefresh size={14} />{ko ? "새로고침" : "Refresh"}</button>
      </header>
      {!canView ? (
        <div className="rc-mod-unavailable" role="status"><IconShield size={20} /><p>{ko ? "기능 리포트는 관리자만 볼 수 있습니다." : "Feature reports are available to administrators only."}</p></div>
      ) : (
        <>
          <label className="rc-mod-search">
            <span className="rc-mod-search-icon"><IconSearch size={16} /></span>
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={ko ? "보고 모듈 검색" : "Search reported modules"} aria-label={ko ? "보고 모듈 검색" : "Search reported modules"} />
          </label>
          <div className="rc-mod-catalog" role="group" aria-label={ko ? "보고 가능한 모듈" : "Reported modules"}>
            {visible.length === 0 ? <p className="rc-mod-empty">{ko ? "일치하는 보고 모듈이 없습니다." : "No reported modules match."}</p> : visible.map((feature) => (
              <button key={feature.id} type="button" aria-pressed={selected === feature.id} className={`rc-mod-feature${selected === feature.id ? " is-selected" : ""}`} onClick={() => choose(feature.id)}>
                <span className="rc-mod-feature-icon">{feature.id === "terminal" ? <IconTerminal size={18} /> : feature.id === "clipboard.text-image" ? <IconLayers size={18} /> : <IconServer size={18} />}</span>
                <span>{ko ? feature.ko : feature.en}</span>
              </button>
            ))}
          </div>
          <div className="rc-mod-detail">
            {!selectedFeature ? (
              <div className="rc-mod-hint"><IconInfo size={18} /><p>{ko ? "기능을 선택하면 상태별 집계를 불러옵니다." : "Select a feature to load its reported counts."}</p></div>
            ) : loading ? (
              <div className="rc-mod-loading" role="status"><span className="rc-mod-spinner" />{ko ? "집계를 불러오는 중…" : "Loading reported counts…"}</div>
            ) : failure ? (
              <div className={`rc-mod-error${failure.kind === "forbidden" ? " is-unavailable" : ""}`} role="alert">
                {failure.kind === "forbidden" ? <IconShield size={18} /> : <IconWarn size={18} />}
                <div className="rc-mod-error-body"><p>{failureText(failure, ko)}</p><button type="button" className="rc-mod-retry" onClick={retry}><IconRefresh size={14} />{ko ? "다시 시도" : "Retry"}</button></div>
              </div>
            ) : report ? (
              <div className="rc-mod-report">
                <div className="rc-mod-report-head"><h3>{ko ? selectedFeature.ko : selectedFeature.en}</h3><span className="rc-mod-asof">{ko ? "조회 시각" : "Query time"} <time dateTime={report.asOf}>{formatTime(report.asOf, ko)}</time></span></div>
                {report.collection.length > 0 ? (
                  <div className="rc-mod-outage-warning" role="status">
                    <IconWarn size={18} />
                    <div>
                      <p>{ko ? "일부 사이트에서 수집이 중단되어 집계가 오래되었을 수 있습니다." : "Some sites have collection outages; counts may be stale."}</p>
                      <ul>
                        {report.collection.map((outage, index) => (
                          <li key={`${outage.site.label}-${index}`}>
                            {outage.site.label}: {outage.lastConfirmedAt ? formatTime(outage.lastConfirmedAt, ko) : ko ? "확인된 적 없음" : "Never confirmed"}
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : null}
                <dl className="rc-mod-stats">
                  {STATUSES.map((status) => (
                    <div key={status} className={`rc-mod-stat rc-mod-stat-${status}`}>
                      <dt>{ko ? STATUS_LABELS[status].ko : STATUS_LABELS[status].en}</dt>
                      <dd>{report.counts[status]}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            ) : null}
          </div>
        </>
      )}
          <p className="rc-mod-note"><IconInfo size={15} /><span>{ko ? "보고된 기능 상태만 표시하며 할당 변경은 지원하지 않습니다." : "Shows reported feature status only; assignment changes are not supported."}</span></p>
        </section>
      </details>
    </div>
  );
}
