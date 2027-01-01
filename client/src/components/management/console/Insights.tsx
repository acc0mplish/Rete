import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ConsoleError, useConsoleApi } from "./consoleApi";
import "./insights.css";

export type InsightsProps = {
  readonly ko: boolean;
  readonly mode: "audit" | "analytics";
};

const AUDIT_LIMIT = 50;
const EXPORT_LIMIT = 1000;
const DAY_MS = 86_400_000;
const LOCAL_INPUT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

/* ---------- strict response parsing: missing values stay unknown ---------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

type AuditItem = {
  id: number; at: number; actor: string; target: string;
  device: string | null; group: string | null; event: string; summary: string;
};
type AuditPage = { items: AuditItem[]; next: number | null; asOf: number };

function parseAuditPage(raw: unknown): AuditPage {
  if (!isRecord(raw) || !Array.isArray(raw.items)) throw new Error("malformed");
  const asOf = finite(raw.asOf);
  if (asOf === null) throw new Error("malformed");
  const items: AuditItem[] = [];
  for (const entry of raw.items) {
    if (!isRecord(entry)) continue;
    const id = finite(entry.id);
    const at = finite(entry.at);
    if (id === null || at === null) continue;
    items.push({
      id, at,
      actor: text(entry.actor) ?? "",
      target: text(entry.target) ?? "",
      device: text(entry.device),
      group: text(entry.group),
      event: text(entry.event) ?? "",
      summary: text(entry.summary) ?? "",
    });
  }
  const next = finite(raw.next);
  return { items, next: next !== null && next >= 0 ? next : null, asOf };
}

type VersionStat = { met: number | null; total: number | null; unknown: number | null };
type RelayStat = { meanMs: number | null; samples: number | null };
type SessionStat = { groups: number | null; participants: number | null };
type DepartmentStat = { id: string; label: string; normal: number | null; total: number | null; unknown: number | null };
type AnalyticsData = {
  asOf: number; version: VersionStat; relay: RelayStat;
  sessions: SessionStat; departments: DepartmentStat[]; stale: boolean;
};

function parseAnalytics(raw: unknown): AnalyticsData {
  if (!isRecord(raw)) throw new Error("malformed");
  const asOf = finite(raw.asOf);
  if (asOf === null) throw new Error("malformed");
  const v = isRecord(raw.version) ? raw.version : {};
  const r = isRecord(raw.relay) ? raw.relay : {};
  const s = isRecord(raw.sessions) ? raw.sessions : {};
  const departments: DepartmentStat[] = [];
  if (Array.isArray(raw.departments)) {
    for (const entry of raw.departments) {
      if (!isRecord(entry)) continue;
      const id = text(entry.id);
      if (id === null) continue;
      departments.push({
        id,
        label: text(entry.label) ?? id,
        normal: finite(entry.normal),
        total: finite(entry.total),
        unknown: finite(entry.unknown),
      });
    }
  }
  return {
    asOf,
    version: { met: finite(v.met), total: finite(v.total), unknown: finite(v.unknown) },
    relay: { meanMs: finite(r.meanMs), samples: finite(r.samples) },
    sessions: { groups: finite(s.groups), participants: finite(s.participants) },
    departments,
    stale: raw.stale === true,
  };
}

/* ---------- shared helpers ---------- */

function isAbort(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function errorMessage(error: unknown, ko: boolean, area: "list" | "analytics" | "export"): string {
  const status = error instanceof ConsoleError ? error.status : -1;
  if (status === 401) return ko ? "세션이 만료되었습니다. 다시 로그인해 주세요." : "Session expired. Please sign in again.";
  if (status === 403) return ko ? "이 정보를 볼 권한이 없습니다." : "You do not have permission to view this.";
  if (status === 0) return ko ? "네트워크 오류가 발생했습니다." : "A network error occurred.";
  if (status === 502 || (error instanceof Error && error.message === "malformed")) {
    return ko ? "응답 형식이 올바르지 않습니다." : "The response was malformed.";
  }
  if (area === "export") return ko ? "CSV를 내보내지 못했습니다." : "Could not export CSV.";
  if (area === "analytics") return ko ? "분석을 불러오지 못했습니다." : "Could not load analytics.";
  return ko ? "감사 기록을 불러오지 못했습니다." : "Could not load the audit log.";
}

function fmtDateTime(ms: number | null, ko: boolean): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(ms);
  } catch {
    return "—";
  }
}

function fmtNumber(value: number | null, ko: boolean): string {
  if (value === null || !Number.isFinite(value)) return "—";
  try {
    return new Intl.NumberFormat(ko ? "ko-KR" : "en-US").format(value);
  } catch {
    return String(value);
  }
}

function fmtPercent(fraction: number | null, ko: boolean): string {
  if (fraction === null || !Number.isFinite(fraction)) return "—";
  try {
    return new Intl.NumberFormat(ko ? "ko-KR" : "en-US", { style: "percent", maximumFractionDigits: 1 }).format(fraction);
  } catch {
    return "—";
  }
}

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ---------- audit ---------- */

type Filters = { from: number; to: number; device: string; group: string; event: string };
type Draft = { from: string; to: string; device: string; group: string; event: string };

function makeDraft(now = Date.now()): Draft {
  const to = Math.floor(now / 60_000) * 60_000;
  return { from: toLocalInput(to - DAY_MS), to: toLocalInput(to), device: "", group: "", event: "" };
}

function parseDraft(draft: Draft): Filters | null {
  if (!LOCAL_INPUT.test(draft.from) || !LOCAL_INPUT.test(draft.to)) return null;
  const from = new Date(draft.from).getTime();
  const to = new Date(draft.to).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return null;
  return {
    from, to,
    device: draft.device.trim().slice(0, 128),
    group: draft.group.trim().slice(0, 128),
    event: draft.event.trim().slice(0, 64),
  };
}

function auditPayload(filters: Filters, limit: number, before?: number): Record<string, unknown> {
  const payload: Record<string, unknown> = { from: filters.from, to: filters.to, limit };
  if (filters.device) payload.device = filters.device;
  if (filters.group) payload.group = filters.group;
  if (filters.event) payload.event = filters.event;
  if (before !== undefined) payload.before = before;
  return payload;
}

function AuditView({ ko }: { ko: boolean }) {
  const api = useConsoleApi();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const [initial] = useState(() => {
    const draft = makeDraft();
    return { draft, filters: parseDraft(draft) };
  });
  const [draft, setDraft] = useState<Draft>(initial.draft);
  const [applied, setApplied] = useState<Filters | null>(initial.filters);
  const [filterError, setFilterError] = useState<string | null>(null);
  const [items, setItems] = useState<AuditItem[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [asOf, setAsOf] = useState<number | null>(null);
  const [cursors, setCursors] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const alive = useRef(true);
  const exportAbort = useRef<AbortController | null>(null);
  const activeUrls = useRef<Set<string>>(new Set());

  useEffect(() => {
    alive.current = true;
    const urls = activeUrls.current;
    return () => {
      alive.current = false;
      exportAbort.current?.abort();
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  useEffect(() => {
    if (!applied) return;
    const controller = new AbortController();
    const before = cursors[cursors.length - 1];
    setLoading(true);
    setError(null);
    api<unknown>("audit.list", auditPayload(applied, AUDIT_LIMIT, before), controller.signal)
      .then((raw) => {
        if (controller.signal.aborted) return;
        const page = parseAuditPage(raw);
        setItems(page.items);
        setNext(page.next);
        setAsOf(page.asOf);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbort(err)) return;
        setError(errorMessage(err, ko, "list"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, applied, cursors, reload, ko]);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = parseDraft(draft);
    if (!parsed) {
      setFilterError(ko ? "시작 시각과 종료 시각을 올바르게 입력해 주세요." : "Enter a valid start and end time.");
      return;
    }
    setFilterError(null);
    setExportNote(null);
    setExportError(null);
    setCursors([]);
    setApplied(parsed);
  };

  const onExport = async () => {
    if (!applied || exporting) return;
    exportAbort.current?.abort();
    const controller = new AbortController();
    exportAbort.current = controller;
    setExporting(true);
    setExportError(null);
    setExportNote(null);
    try {
      const raw = await api<unknown>("audit.export", auditPayload(applied, EXPORT_LIMIT), controller.signal);
      if (controller.signal.aborted || !alive.current) return;
      if (!isRecord(raw)) throw new Error("malformed");
      const csv = raw.csv;
      const count = finite(raw.count);
      if (typeof csv !== "string" || count === null || finite(raw.asOf) === null) throw new Error("malformed");
      const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
      activeUrls.current.add(url);
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = `rete-audit-${applied.from}-${applied.to}.csv`;
        link.rel = "noopener";
        link.style.display = "none";
        document.body.appendChild(link);
        try {
          link.click();
        } finally {
          link.remove();
        }
      } finally {
        setTimeout(() => {
          URL.revokeObjectURL(url);
          activeUrls.current.delete(url);
        }, 0);
      }
      setExportNote(ko ? `${fmtNumber(count, true)}건을 CSV로 내보냈습니다.` : `Exported ${fmtNumber(count, false)} rows to CSV.`);
    } catch (err: unknown) {
      if (isAbort(err) || controller.signal.aborted || !alive.current) return;
      setExportError(errorMessage(err, ko, "export"));
    } finally {
      if (exportAbort.current === controller) {
        exportAbort.current = null;
        if (alive.current) setExporting(false);
      }
    }
  };

  const field = (key: keyof Draft, label: string, type: "datetime-local" | "text", maxLength?: number) => {
    const id = `${baseId}-${key}`;
    return (
      <div className="ins-field" key={key}>
        <label htmlFor={id}>{label}</label>
        <input
          id={id}
          name={key}
          type={type}
          value={draft[key]}
          maxLength={maxLength}
          required={type === "datetime-local"}
          onChange={(e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }))}
        />
      </div>
    );
  };

  return (
    <section className="ins-root" aria-labelledby={titleId} data-mode="audit">
      <header className="ins-head">
        <h1 id={titleId} className="ins-title">{ko ? "감사 로그" : "Audit log"}</h1>
        <button
          type="button"
          className="ins-btn ins-btn--primary"
          onClick={() => { void onExport(); }}
          disabled={!applied || exporting}
          aria-busy={exporting}
        >
          {exporting ? (ko ? "내보내는 중…" : "Exporting…") : (ko ? "CSV 내보내기" : "Export CSV")}
        </button>
      </header>

      <form className="ins-filters" onSubmit={onSubmit} aria-label={ko ? "감사 로그 필터" : "Audit log filters"}>
        {field("from", ko ? "시작 시각" : "From", "datetime-local")}
        {field("to", ko ? "종료 시각" : "To", "datetime-local")}
        {field("device", ko ? "기기" : "Device", "text", 128)}
        {field("group", ko ? "그룹" : "Group", "text", 128)}
        {field("event", ko ? "이벤트" : "Event", "text", 64)}
        <button type="submit" className="ins-btn ins-filters__submit" disabled={loading}>
          {ko ? "조회" : "Apply"}
        </button>
      </form>

      {filterError && <p className="ins-msg ins-msg--error" role="alert">{filterError}</p>}
      {exportError && <p className="ins-msg ins-msg--error" role="alert">{exportError}</p>}
      {exportNote && <p className="ins-msg" role="status">{exportNote}</p>}
      {error && (
        <div className="ins-msg ins-msg--error" role="alert">
          <span>{error}</span>
          <button type="button" className="ins-btn" onClick={() => setReload((r) => r + 1)}>
            {ko ? "다시 시도" : "Retry"}
          </button>
        </div>
      )}

      <div className="ins-table-wrap" aria-busy={loading}>
        <table className="ins-table">
          <caption className="ins-sr">{ko ? "감사 기록" : "Audit entries"}</caption>
          <thead>
            <tr>
              <th scope="col">{ko ? "일시" : "Date"}</th>
              <th scope="col">{ko ? "수행자" : "Actor"}</th>
              <th scope="col">{ko ? "이벤트" : "Event"}</th>
              <th scope="col">{ko ? "대상" : "Target"}</th>
              <th scope="col">{ko ? "요약" : "Summary"}</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 ? (
              <tr>
                <td colSpan={5} className="ins-empty">
                  {loading
                    ? (ko ? "불러오는 중…" : "Loading…")
                    : error
                      ? (ko ? "기록을 표시할 수 없습니다." : "Entries unavailable.")
                      : (ko ? "감사 기록이 없습니다." : "No audit entries.")}
                </td>
              </tr>
            ) : items.map((item) => (
              <tr key={item.id}>
                <td className="ins-nowrap">{fmtDateTime(item.at, ko)}</td>
                <td title={item.actor || undefined}>{item.actor || "—"}</td>
                <td><span className="ins-event">{item.event || "—"}</span></td>
                <td title={item.target || undefined}>{item.target || "—"}</td>
                <td className="ins-summary" title={item.summary || undefined}>{item.summary || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <footer className="ins-foot">
        <span className="ins-meta">
          {ko ? "기준 시각" : "As of"} {fmtDateTime(asOf, ko)}
          {loading && items.length > 0 ? (ko ? " · 불러오는 중…" : " · Loading…") : ""}
        </span>
        <div className="ins-pager">
          <button
            type="button"
            className="ins-btn"
            onClick={() => setCursors((prev) => prev.slice(0, -1))}
            disabled={loading || cursors.length === 0}
          >
            {ko ? "이전" : "Previous"}
          </button>
          <button
            type="button"
            className="ins-btn"
            onClick={() => { if (next !== null) setCursors((prev) => [...prev, next]); }}
            disabled={loading || next === null}
          >
            {ko ? "다음" : "Next"}
          </button>
        </div>
      </footer>
    </section>
  );
}

/* ---------- analytics ---------- */

function DepartmentRow({ dept, ko }: { dept: DepartmentStat; ko: boolean }) {
  const total = dept.total;
  const normal = dept.normal;
  const unknown = dept.unknown;
  const hasBar = total !== null && total > 0 && normal !== null;
  const normalShare = hasBar && normal !== null && total !== null ? Math.min(Math.max(normal, 0), total) / total : 0;
  const unknownCount = hasBar && unknown !== null ? Math.max(unknown, 0) : 0;
  const remaining = hasBar && total !== null && normal !== null ? Math.max(0, total - Math.max(normal, 0)) : 0;
  const unknownShare = hasBar && total !== null ? Math.min(unknownCount, remaining) / total : 0;
  const otherShare = hasBar && total !== null ? Math.max(0, remaining / total - unknownShare) : 0;
  const barLabel = `${dept.label}: ${ko ? "정상" : "normal"} ${fmtNumber(normal, ko)} / ${fmtNumber(total, ko)}, ${ko ? "미확인" : "unknown"} ${fmtNumber(unknown, ko)}`;
  return (
    <li className="ins-dept">
      <div className="ins-dept-top">
        <span className="ins-dept-name">{dept.label}</span>
        <span className="ins-dept-counts">
          {fmtPercent(hasBar ? normalShare : null, ko)}
          {" · "}{ko ? "정상" : "Normal"} {fmtNumber(normal, ko)}/{fmtNumber(total, ko)}
          {unknown !== null ? ` · ${ko ? "미확인" : "Unknown"} ${fmtNumber(unknown, ko)}` : ""}
        </span>
      </div>
      <div className="ins-bar" role="img" aria-label={barLabel}>
        {hasBar ? (
          <>
            <span className="ins-bar-seg ins-bar-seg--normal" style={{ width: `${normalShare * 100}%` }} />
            <span className="ins-bar-seg ins-bar-seg--unknown" style={{ width: `${unknownShare * 100}%` }} />
            <span className="ins-bar-seg ins-bar-seg--other" style={{ width: `${otherShare * 100}%` }} />
          </>
        ) : <span className="ins-bar-empty" />}
      </div>
    </li>
  );
}

function AnalyticsView({ ko }: { ko: boolean }) {
  const api = useConsoleApi();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api<unknown>("analytics.read", {}, controller.signal)
      .then((raw) => {
        if (controller.signal.aborted) return;
        setData(parseAnalytics(raw));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbort(err)) return;
        setError(errorMessage(err, ko, "analytics"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [api, ko, reload]);

  const version = data?.version ?? null;
  const versionRatio = version !== null && version.met !== null && version.total !== null &&
    version.total > 0 && version.met >= 0
    ? Math.min(1, version.met / version.total)
    : null;
  const relayKnown = data !== null && data.relay.meanMs !== null && data.relay.samples !== null &&
    data.relay.samples > 0
    ? data.relay.meanMs
    : null;
  const groups = data?.sessions.groups ?? null;
  const participants = data?.sessions.participants ?? null;
  const showError = error !== null;
  const showStale = !showError && data?.stale === true;

  return (
    <section className="ins-root" aria-labelledby={titleId} data-mode="analytics">
      <header className="ins-head">
        <div className="ins-head-main">
          <h1 id={titleId} className="ins-title">{ko ? "분석" : "Analytics"}</h1>
          <span className="ins-meta">{ko ? "기준 시각" : "As of"} {fmtDateTime(data?.asOf ?? null, ko)}</span>
        </div>
        <div className="ins-head-actions">
          {(showError || showStale) && (
            <span className={`ins-badge ${showError ? "ins-badge--error" : "ins-badge--warn"}`} role="status">
              {showError ? (ko ? "오류" : "Error") : (ko ? "지연" : "Stale")}
            </span>
          )}
          <button
            type="button"
            className="ins-btn"
            onClick={() => setReload((r) => r + 1)}
            disabled={loading}
            aria-busy={loading}
          >
            {loading ? (ko ? "새로고침 중…" : "Refreshing…") : (ko ? "새로고침" : "Refresh")}
          </button>
        </div>
      </header>

      {error && <p className="ins-msg ins-msg--error" role="alert">{error}</p>}

      <div className="ins-panels" aria-busy={loading}>
        <section className="ins-panel" aria-labelledby={`${baseId}-version`}>
          <h2 id={`${baseId}-version`} className="ins-panel-label">{ko ? "버전 준수율" : "Version compliance"}</h2>
          <p className="ins-panel-value">{fmtPercent(versionRatio, ko)}</p>
          <p className="ins-panel-sub">
            {version !== null && version.met !== null && version.total !== null
              ? `${fmtNumber(version.met, ko)} / ${fmtNumber(version.total, ko)}`
              : (ko ? "알 수 없음" : "Unknown")}
            {version !== null && version.unknown !== null
              ? ` · ${ko ? "미확인" : "Unknown"} ${fmtNumber(version.unknown, ko)}`
              : ""}
          </p>
        </section>
        <section className="ins-panel" aria-labelledby={`${baseId}-relay`}>
          <h2 id={`${baseId}-relay`} className="ins-panel-label">{ko ? "평균 릴레이 RTT" : "Mean relay RTT"}</h2>
          <p className="ins-panel-value">{relayKnown !== null ? `${fmtNumber(relayKnown, ko)} ms` : "—"}</p>
          <p className="ins-panel-sub">
            {data !== null && data.relay.samples !== null
              ? (ko ? `표본 ${fmtNumber(data.relay.samples, ko)}개` : `${fmtNumber(data.relay.samples, ko)} samples`)
              : (ko ? "표본 알 수 없음" : "Samples unknown")}
          </p>
        </section>
        <section className="ins-panel" aria-labelledby={`${baseId}-sessions`}>
          <h2 id={`${baseId}-sessions`} className="ins-panel-label">{ko ? "그룹 세션·참가자" : "Group sessions & participants"}</h2>
          <p className="ins-panel-value">{fmtNumber(groups, ko)}</p>
          <p className="ins-panel-sub">
            {ko ? "참가자" : "Participants"} {fmtNumber(participants, ko)}
          </p>
        </section>
      </div>

      <section className="ins-depts" aria-labelledby={`${baseId}-depts`}>
        <div className="ins-depts-head">
          <h2 id={`${baseId}-depts`} className="ins-subtitle">{ko ? "부서별 준수 현황" : "Compliance by department"}</h2>
          <ul className="ins-legend" aria-hidden="true">
            <li><span className="ins-dot ins-dot--normal" />{ko ? "정상" : "Normal"}</li>
            <li><span className="ins-dot ins-dot--unknown" />{ko ? "미확인" : "Unknown"}</li>
            <li><span className="ins-dot ins-dot--other" />{ko ? "미준수" : "Non-compliant"}</li>
          </ul>
        </div>
        {data !== null && data.departments.length > 0 ? (
          <ul className="ins-dept-list">
            {data.departments.map((dept) => <DepartmentRow key={dept.id} dept={dept} ko={ko} />)}
          </ul>
        ) : (
          <p className="ins-empty ins-empty--inline">
            {loading && data === null
              ? (ko ? "불러오는 중…" : "Loading…")
              : (ko ? "부서 데이터가 없습니다." : "No department data.")}
          </p>
        )}
      </section>
    </section>
  );
}

export function Insights({ ko, mode }: InsightsProps) {
  return mode === "audit" ? <AuditView ko={ko} /> : <AnalyticsView ko={ko} />;
}
