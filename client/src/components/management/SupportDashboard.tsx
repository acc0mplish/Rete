import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { createSupportApi, SupportAccessError, type SupportPreviewRow } from "../../../management/supportApi.ts";
import { SupportTermination } from "./SupportTermination.tsx";
import { useWorkspaceLanguage } from "./workspaceLanguage.ts";
import "./supportDashboardFilter.css";

type Filter = "all" | "active" | "waiting" | "terminated";
type Language = "ko" | "en";

const filters: readonly Filter[] = ["all", "active", "waiting", "terminated"];

const copy = {
  ko: {
    synthetic: "합성 지원 세션",
    list: "합성 지원 세션 조회",
    busy: "지원 세션 확인 중",
    access: "지원 세션 접근 권한을 다시 확인하세요.",
    unavailable: "지원 세션 상태를 확인할 수 없습니다. 다시 조회하세요.",
    language: "언어",
    languages: { ko: "한국어", en: "English" },
    filterLabel: "세션 상태 필터",
    filters: { all: "전체", active: "활성", waiting: "대기/미도달", terminated: "종료됨" },
    searchLabel: "세션 ID 또는 사이트 검색",
    searchPlaceholder: "세션 ID 또는 사이트",
    noMatch: "필터와 검색 조건에 일치하는 세션이 없습니다.",
    confirmStop: "종료 요청 확인",
    cancel: "취소",
    stop: "종료 요청",
  },
  en: {
    synthetic: "Synthetic support sessions",
    list: "Refresh synthetic support sessions",
    busy: "Checking support sessions",
    access: "Check support session access again.",
    unavailable: "Support session status is unavailable. Refresh again.",
    language: "Language",
    languages: { ko: "한국어", en: "English" },
    filterLabel: "Filter sessions by state",
    filters: { all: "All", active: "Active", waiting: "Pending/Unreached", terminated: "Terminated" },
    searchLabel: "Search by session ID or site",
    searchPlaceholder: "Session ID or site",
    noMatch: "No sessions match the filter and search.",
    confirmStop: "Confirm stop request",
    cancel: "Cancel",
    stop: "Request stop",
  },
} as const;

function matchesFilter(row: SupportPreviewRow, filter: Filter) {
  if (filter === "all") return true;
  if (filter === "waiting") return row.state === "pending" || row.state === "unreached";
  return row.state === filter;
}

export function SupportDashboard({ scopeRevision, sessionRevision }: {
  scopeRevision: string;
  sessionRevision: string;
}) {
  const workspaceLanguage = useWorkspaceLanguage();
  const api = useMemo(() => createSupportApi(scopeRevision, sessionRevision), [scopeRevision, sessionRevision]);
  const request = useRef<AbortController | null>(null);
  const [rows, setRows] = useState<SupportPreviewRow[] | null>(null);
  const [target, setTarget] = useState<SupportPreviewRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"access" | "unavailable" | null>(null);
  const [language, setLanguage] = useState<Language>("ko");
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  useLayoutEffect(() => {
    setTarget(null);
    setRows(null);
    setError(null);
    setBusy(false);
    setFilter("all");
    setSearch("");
    return () => {
      request.current?.abort();
      request.current = null;
    };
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

  const redesign = import.meta.env?.VITE_RETE_REDESIGN === "1";
  const activeLanguage: Language = workspaceLanguage ?? language;
  const labels = copy[activeLanguage];
  const counts: Record<Filter, number> = { all: 0, active: 0, waiting: 0, terminated: 0 };
  for (const item of rows ?? []) {
    if (item.state === "active") counts.active += 1;
    else if (item.state === "terminated") counts.terminated += 1;
    else counts.waiting += 1;
  }
  counts.all = rows?.length ?? 0;
  const query = search.trim().toLowerCase();
  const visible = rows === null ? null : !redesign ? rows : rows.filter(item =>
    matchesFilter(item, filter) &&
    (!query || item.id.toLowerCase().includes(query) || item.siteId.toLowerCase().includes(query)));
  const noMatch = redesign && rows !== null && rows.length > 0 && visible?.length === 0;

  return <section className="mgmt-support-termination" aria-label={labels.synthetic} data-testid="support-dashboard">
    {redesign && workspaceLanguage === null && <div className="mgmt-support-dashboard__toolbar" role="group" aria-label={labels.language}>
      {(Object.keys(labels.languages) as Language[]).map(code => <button type="button" key={code}
        aria-pressed={activeLanguage === code} lang={code} onClick={() => setLanguage(code)}>
        {labels.languages[code]}
      </button>)}
    </div>}
    <button type="button" disabled={busy || error === "access"} data-testid="support-list"
      onClick={() => void update()}>{labels.list}</button>
    {redesign && rows !== null && <div className="mgmt-support-dashboard__filters">
      <div role="group" aria-label={labels.filterLabel} className="mgmt-support-dashboard__filter-buttons">
        {filters.map(value => <button type="button" key={value} aria-pressed={filter === value}
          data-testid={`support-filter-${value}`} onClick={() => {
            setFilter(value);
            setTarget(null);
          }}>
          {labels.filters[value]} <span data-testid={`support-count-${value}`}>{counts[value]}</span>
        </button>)}
      </div>
      <label className="mgmt-support-dashboard__search">
        <span>{labels.searchLabel}</span>
        <input type="search" value={search} placeholder={labels.searchPlaceholder} data-testid="support-search"
          onChange={event => {
            setSearch(event.target.value);
            setTarget(null);
          }} />
      </label>
    </div>}
    {busy && <p role="status">{labels.busy}</p>}
    {error && <p role="alert">{error === "access" ? labels.access : labels.unavailable}</p>}
    {noMatch && <p role="status">{labels.noMatch}</p>}
    <SupportTermination rows={noMatch ? null : visible} language={redesign ? activeLanguage : "ko"} renderAction={row => {
      const item = rows?.find(candidate => candidate.id === row.id);
      if (!item?.canStop) return null;
      return target === item ? <div className="mgmt-support-termination__actions">
        <button type="button" data-testid="support-stop-confirm" onClick={() => void update(item)}>{labels.confirmStop}</button>
        <button type="button" onClick={() => setTarget(null)}>{labels.cancel}</button>
      </div> : <button type="button" data-testid="support-stop" onClick={() => setTarget(item)}>{labels.stop}</button>;
    }} />
  </section>;
}
