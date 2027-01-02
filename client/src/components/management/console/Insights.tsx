import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ConsoleError, useConsoleApi, useConsoleRevision } from "./consoleApi";
import { useAuditExportGuard } from "./auditExportGuard";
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
type AuditEventCount = { event: string; count: number };
type AuditPage = {
  items: AuditItem[];
  next: number | null;
  asOf: number;
  total: number | null;
  events: AuditEventCount[];
};
type AuditExportResult = {
  url: string;
  filename: string;
  count: number;
  total: number | null;
  truncated: boolean;
};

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
  const events: AuditEventCount[] = [];
  if (Array.isArray(raw.events)) {
    for (const entry of raw.events) {
      if (!isRecord(entry)) continue;
      const event = text(entry.event);
      const count = finite(entry.count);
      if (event === null || count === null || count < 0) continue;
      events.push({ event, count });
    }
  }
  const next = finite(raw.next);
  const total = finite(raw.total);
  return {
    items,
    next: next !== null && next >= 0 ? next : null,
    asOf,
    total: total !== null && total >= 0 ? total : null,
    events,
  };
}

function parseAuditExport(raw: unknown): Omit<AuditExportResult, "url" | "filename"> & { csv: string } {
  if (!isRecord(raw)) throw new Error("malformed");
  const csv = raw.csv;
  const count = finite(raw.count);
  const asOf = finite(raw.asOf);
  if (typeof csv !== "string" || count === null || count < 0 || asOf === null) throw new Error("malformed");
  const total = finite(raw.total);
  const safeTotal = total !== null && total >= 0 ? total : null;
  const truncated = typeof raw.truncated === "boolean"
    ? raw.truncated
    : safeTotal !== null && safeTotal > count;
  return { csv, count, total: safeTotal, truncated };
}

type VersionStat = { met: number | null; total: number | null; unknown: number | null };
type RelayStat = { meanMs: number | null; samples: number | null };
type SessionStat = { groups: number | null; participants: number | null; guests: number | null };
type DepartmentStat = {
  id: string; label: string; normal: number | null; total: number | null;
  unknown: number | null; overdue: number | null;
};
type AnalyticsData = {
  asOf: number; version: VersionStat; relay: RelayStat;
  sessions: SessionStat; departments: DepartmentStat[];
  organizationDepartments: DepartmentStat[] | null; stale: boolean;
};

function parseDepartmentStats(raw: unknown): DepartmentStat[] {
  const rows: DepartmentStat[] = [];
  if (!Array.isArray(raw)) return rows;
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const id = text(entry.id);
    if (id === null) continue;
    rows.push({
      id,
      label: text(entry.label) ?? id,
      normal: finite(entry.normal),
      total: finite(entry.total),
      unknown: finite(entry.unknown),
      overdue: finite(entry.overdue),
    });
  }
  return rows;
}

function parseAnalytics(raw: unknown): AnalyticsData {
  if (!isRecord(raw)) throw new Error("malformed");
  const asOf = finite(raw.asOf);
  if (asOf === null) throw new Error("malformed");
  const v = isRecord(raw.version) ? raw.version : {};
  const r = isRecord(raw.relay) ? raw.relay : {};
  const s = isRecord(raw.sessions) ? raw.sessions : {};
  const departments = parseDepartmentStats(raw.departments);
  const organizationDepartments = Array.isArray(raw.organizationDepartments)
    ? parseDepartmentStats(raw.organizationDepartments)
    : null;
  return {
    asOf,
    version: { met: finite(v.met), total: finite(v.total), unknown: finite(v.unknown) },
    relay: { meanMs: finite(r.meanMs), samples: finite(r.samples) },
    sessions: { groups: finite(s.groups), participants: finite(s.participants), guests: finite(s.guests) },
    departments,
    organizationDepartments,
    stale: raw.stale === true,
  };
}

/* ---------- shared helpers ---------- */

function isAbort(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function isAuthFailure(error: unknown): boolean {
  return error instanceof ConsoleError && (error.status === 401 || error.status === 403);
}

type ConflictKind = "stale-cursor" | "stale-scope" | "stale-session" | "conflict";

function normalizeConflictToken(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
}

function knownConflictToken(normalized: string): ConflictKind | null {
  if (normalized === "stale-cursor") return "stale-cursor";
  if (normalized === "stale-scope") return "stale-scope";
  if (normalized === "stale-session") return "stale-session";
  return null;
}

function explicitConflictKind(value: string): ConflictKind | null {
  const normalized = normalizeConflictToken(value);
  const direct = knownConflictToken(normalized);
  if (direct !== null) return direct;
  const tokens = normalized.split(/[.\/:_-]+/).filter((token) => token.length > 0);
  if (tokens.length < 2) return null;
  return knownConflictToken(tokens.slice(-2).join("-"));
}

function conflictKind(error: unknown): ConflictKind | null {
  if (!(error instanceof ConsoleError) || error.status !== 409) return null;
  const record = error as unknown as Record<string, unknown>;
  for (const key of ["code", "errorCode"]) {
    const value = record[key];
    if (typeof value !== "string" || value.trim() === "") continue;
    return explicitConflictKind(value) ?? "conflict";
  }
  for (const key of ["error", "kind", "reason", "detail", "message"]) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const normalized = normalizeConflictToken(value);
    if (normalized.includes("stale-cursor")) return "stale-cursor";
    if (normalized.includes("stale-scope")) return "stale-scope";
    if (normalized.includes("stale-session")) return "stale-session";
  }
  return "conflict";
}

function staleIdentityKind(error: unknown): "stale-scope" | "stale-session" | null {
  if (!(error instanceof ConsoleError) || (error.status !== 403 && error.status !== 409)) return null;
  const record = error as unknown as Record<string, unknown>;
  for (const key of ["code", "errorCode"]) {
    const value = record[key];
    if (typeof value !== "string" || value.trim() === "") continue;
    if (/^http-\d+$/i.test(value.trim())) continue;
    const kind = explicitConflictKind(value);
    if (kind === "stale-scope" || kind === "stale-session") return kind;
    return null;
  }
  for (const key of ["error", "kind", "reason", "detail", "message"]) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const normalized = normalizeConflictToken(value);
    if (normalized.includes("stale-scope")) return "stale-scope";
    if (normalized.includes("stale-session")) return "stale-session";
  }
  return null;
}

// Non-sensitive stop-until-manual-retry marker that survives a provider remount
// on the audit page. No filters, rows, downloads, or identity revisions live here.
let auditStaleStopIndicator = false;
let auditStaleStopClear: ReturnType<typeof setTimeout> | null = null;
let auditViewGeneration = 0;

function cancelAuditStaleStopClear(): void {
  if (auditStaleStopClear !== null) {
    clearTimeout(auditStaleStopClear);
    auditStaleStopClear = null;
  }
}

function clearAuditStaleStop(): void {
  auditStaleStopIndicator = false;
  cancelAuditStaleStopClear();
}

function retainAuditStaleStopOnLeave(): void {
  cancelAuditStaleStopClear();
  auditStaleStopClear = setTimeout(() => {
    auditStaleStopClear = null;
    auditStaleStopIndicator = false;
  }, 0);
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

function clippedCount(result: AuditExportResult): number | null {
  return result.total !== null ? Math.max(0, result.total - result.count) : null;
}

function describeExport(result: AuditExportResult, ko: boolean): string {
  const count = fmtNumber(result.count, ko);
  if (!result.truncated) {
    return ko ? `${count}건을 CSV로 내보냈습니다.` : `Exported ${count} rows to CSV.`;
  }
  const clipped = clippedCount(result);
  if (result.total !== null && clipped !== null) {
    const total = fmtNumber(result.total, ko);
    const clippedText = fmtNumber(clipped, ko);
    return ko
      ? `전체 ${total}건 중 ${count}건을 CSV로 내보냈습니다(${clippedText}건 잘림).`
      : `Exported ${count} of ${total} rows to CSV (${clippedText} clipped).`;
  }
  return ko
    ? `CSV로 ${count}건을 내보냈습니다(일부 잘림).`
    : `Exported ${count} rows to CSV (truncated).`;
}

function downloadLabel(result: AuditExportResult, ko: boolean): string {
  const count = fmtNumber(result.count, ko);
  if (!result.truncated) {
    return ko ? `CSV 다운로드 (${count}건)` : `Download CSV (${count} rows)`;
  }
  const clipped = clippedCount(result);
  if (result.total !== null && clipped !== null) {
    const total = fmtNumber(result.total, ko);
    const clippedText = fmtNumber(clipped, ko);
    return ko
      ? `CSV 다운로드 (전체 ${total}건 중 ${count}건, ${clippedText}건 잘림)`
      : `Download CSV (${count} of ${total} rows, ${clippedText} clipped)`;
  }
  return ko
    ? `CSV 다운로드 (${count}건, 일부 잘림)`
    : `Download CSV (${count} rows, truncated)`;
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
  const toInput = new Date(draft.to).getTime();
  if (!Number.isFinite(from) || !Number.isFinite(toInput) || from > toInput) return null;
  const to = toInput + 59_999;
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
  if (before !== undefined) {
    payload.before = before;
    payload.beforeKind = "id";
  }
  return payload;
}

function AuditView({ ko }: { ko: boolean }) {
  const api = useConsoleApi();
  const revision = useConsoleRevision();
  const exportGuard = useAuditExportGuard();
  const exportGuardState = exportGuard.state;
  const exportUsable = exportGuardState.usable && !exportGuardState.signal.aborted;
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const [initial] = useState(() => {
    const draft = makeDraft();
    const stopped = auditStaleStopIndicator;
    return { draft, filters: parseDraft(draft), stopped };
  });
  const stoppedRef = useRef(initial.stopped);
  const [draft, setDraft] = useState<Draft>(initial.draft);
  const [applied, setApplied] = useState<Filters | null>(initial.filters);
  const [filterError, setFilterError] = useState<string | null>(null);
  const [items, setItems] = useState<AuditItem[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [asOf, setAsOf] = useState<number | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [events, setEvents] = useState<AuditEventCount[]>([]);
  const [cursors, setCursors] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(() => (
    initial.stopped ? errorMessage(null, ko, "list") : null
  ));
  const [reload, setReload] = useState(0);
  const [authFailed, setAuthFailed] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportResult, setExportResult] = useState<AuditExportResult | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [scopeApi, setScopeApi] = useState(() => api);
  const [scopeRevision, setScopeRevision] = useState(() => revision);
  const alive = useRef(true);
  const epoch = useRef(0);
  const listAbort = useRef<AbortController | null>(null);
  const exportAbort = useRef<AbortController | null>(null);
  const exportSeq = useRef(0);
  const activeUrls = useRef<Set<string>>(new Set());
  const cursorRetried = useRef(false);
  const userQueryGen = useRef(0);
  const exportUserGen = useRef(0);

  const clearExportUrls = useCallback(() => {
    for (const url of activeUrls.current) URL.revokeObjectURL(url);
    activeUrls.current.clear();
  }, []);

  const resetExport = useCallback(() => {
    exportSeq.current += 1;
    exportAbort.current?.abort();
    exportAbort.current = null;
    clearExportUrls();
    setExporting(false);
    setExportResult(null);
    setExportError(null);
  }, [clearExportUrls]);

  useEffect(() => {
    resetExport();
  }, [exportGuardState.signal, exportGuardState.epoch, exportGuardState.usable, resetExport]);

  const clearContent = useCallback(() => {
    epoch.current += 1;
    listAbort.current?.abort();
    listAbort.current = null;
    resetExport();
    setItems([]);
    setNext(null);
    setAsOf(null);
    setTotal(null);
    setEvents([]);
    setCursors((prev) => (prev.length === 0 ? prev : []));
    setLoading(false);
    setError(null);
    setFilterError(null);
  }, [resetExport]);

  const beginQuery = useCallback(() => {
    epoch.current += 1;
    listAbort.current?.abort();
    listAbort.current = null;
    resetExport();
    setItems([]);
    setNext(null);
    setAsOf(null);
    setTotal(null);
    setEvents([]);
    setError(null);
    setLoading(true);
  }, [resetExport]);

  const resetScope = useCallback((message: string) => {
    cancelAuditStaleStopClear();
    auditStaleStopIndicator = true;
    stoppedRef.current = true;
    clearContent();
    cursorRetried.current = false;
    const freshDraft = makeDraft();
    const freshFilters = parseDraft(freshDraft);
    setDraft(freshDraft);
    setFilterError(null);
    setAuthFailed(false);
    setApplied(freshFilters);
    setLoading(false);
    setError(message);
  }, [clearContent]);

  const stopConflict = useCallback((message: string) => {
    stoppedRef.current = true;
    clearContent();
    setLoading(false);
    setError(message);
  }, [clearContent]);

  const failAuth = useCallback((message: string) => {
    clearAuditStaleStop();
    stoppedRef.current = false;
    cursorRetried.current = false;
    clearContent();
    const freshDraft = makeDraft();
    setDraft(freshDraft);
    setApplied(null);
    setAuthFailed(true);
    setError(message);
  }, [clearContent]);

  useEffect(() => {
    alive.current = true;
    const generation = ++auditViewGeneration;
    cancelAuditStaleStopClear();
    const urls = activeUrls.current;
    return () => {
      alive.current = false;
      epoch.current += 1;
      exportSeq.current += 1;
      listAbort.current?.abort();
      exportAbort.current?.abort();
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
      if (
        stoppedRef.current &&
        auditStaleStopIndicator &&
        auditViewGeneration === generation
      ) {
        retainAuditStaleStopOnLeave();
      }
    };
  }, []);

  const scopeReady = scopeApi === api && scopeRevision === revision;

  useEffect(() => {
    if (scopeReady) return;
    clearContent();
    const freshDraft = makeDraft();
    const freshFilters = parseDraft(freshDraft);
    cursorRetried.current = false;
    setDraft(freshDraft);
    setApplied(freshFilters);
    setCursors((prev) => (prev.length === 0 ? prev : []));
    setLoading(!stoppedRef.current && freshFilters !== null);
    setAuthFailed(false);
    setScopeApi(() => api);
    setScopeRevision(revision);
  }, [api, revision, scopeReady, clearContent]);

  useEffect(() => {
    if (!scopeReady || !applied || authFailed) return;
    if (stoppedRef.current) {
      setLoading(false);
      setError((prev) => prev ?? errorMessage(null, ko, "list"));
      return;
    }
    beginQuery();
    const controller = new AbortController();
    listAbort.current = controller;
    const myEpoch = epoch.current;
    const myUserGen = userQueryGen.current;
    const before = cursors[cursors.length - 1];
    api<unknown>("audit.list", auditPayload(applied, AUDIT_LIMIT, before), controller.signal)
      .then((raw) => {
        if (controller.signal.aborted || !alive.current || myEpoch !== epoch.current) return;
        const page = parseAuditPage(raw);
        setItems(page.items);
        setNext(page.next);
        setAsOf(page.asOf);
        setTotal(page.total);
        setEvents(page.events);
      })
      .catch((err: unknown) => {
        if (!alive.current) return;
        if (staleIdentityKind(err) !== null) {
          if (
            (controller.signal.aborted || myEpoch !== epoch.current) &&
            myUserGen !== userQueryGen.current
          ) return;
          resetScope(errorMessage(null, ko, "list"));
          return;
        }
        if (controller.signal.aborted || isAbort(err) || myEpoch !== epoch.current) return;
        if (isAuthFailure(err)) {
          failAuth(errorMessage(err, ko, "list"));
          return;
        }
        const conflict = conflictKind(err);
        if (conflict !== null) {
          const message = errorMessage(err, ko, "list");
          if (conflict === "stale-cursor") {
            if (cursors.length > 0 && !cursorRetried.current) {
              cursorRetried.current = true;
              setItems([]);
              setNext(null);
              setAsOf(null);
              setTotal(null);
              setEvents([]);
              setError(null);
              setCursors((prev) => (prev.length === 0 ? prev : []));
              return;
            }
            stopConflict(message);
            return;
          }
          if (conflict === "stale-scope" || conflict === "stale-session") {
            resetScope(errorMessage(null, ko, "list"));
            return;
          }
          stopConflict(message);
          return;
        }
        setItems([]);
        setNext(null);
        setAsOf(null);
        setTotal(null);
        setEvents([]);
        setError(errorMessage(err, ko, "list"));
      })
      .finally(() => {
        if (listAbort.current === controller) listAbort.current = null;
        if (!controller.signal.aborted && myEpoch === epoch.current && alive.current) setLoading(false);
      });
    return () => {
      controller.abort();
      if (listAbort.current === controller) listAbort.current = null;
    };
  }, [scopeReady, api, applied, cursors, reload, ko, authFailed, beginQuery, resetScope, stopConflict, failAuth]);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = parseDraft(draft);
    if (!parsed) {
      setFilterError(ko ? "시작 시각과 종료 시각을 올바르게 입력해 주세요." : "Enter a valid start and end time.");
      return;
    }
    clearAuditStaleStop();
    stoppedRef.current = false;
    setFilterError(null);
    setAuthFailed(false);
    cursorRetried.current = false;
    userQueryGen.current += 1;
    setCursors([]);
    beginQuery();
    setApplied(parsed);
  };

  const onRetry = () => {
    clearAuditStaleStop();
    stoppedRef.current = false;
    cursorRetried.current = false;
    userQueryGen.current += 1;
    setFilterError(null);
    let target: Filters;
    if (authFailed || applied === null) {
      const freshDraft = makeDraft();
      const parsed = parseDraft(freshDraft);
      if (!parsed) return;
      setDraft(freshDraft);
      target = parsed;
    } else {
      target = applied;
    }
    beginQuery();
    setAuthFailed(false);
    setApplied(target);
    setReload((r) => r + 1);
  };

  const onExport = async () => {
    const liveGuard = exportGuard.gate ? exportGuard.gate.getSnapshot() : null;
    if (liveGuard && (!liveGuard.usable || liveGuard.signal.aborted)) return;
    const gateSignal = liveGuard ? liveGuard.signal : null;
    if (!applied || exporting || loading || error !== null || authFailed || !scopeReady) return;
    const myEpoch = epoch.current;
    const myUserGen = userQueryGen.current;
    exportUserGen.current += 1;
    const myExportUserGen = exportUserGen.current;
    const seq = exportSeq.current + 1;
    exportSeq.current = seq;
    exportAbort.current?.abort();
    exportAbort.current = null;
    clearExportUrls();
    setExportResult(null);
    setExportError(null);
    const controller = new AbortController();
    exportAbort.current = controller;
    const abortFromGate = () => controller.abort();
    if (gateSignal) {
      if (gateSignal.aborted) abortFromGate();
      else gateSignal.addEventListener("abort", abortFromGate, { once: true });
    }
    const stale = () => (
      controller.signal.aborted ||
      (gateSignal !== null && gateSignal.aborted) ||
      !alive.current ||
      seq !== exportSeq.current ||
      myEpoch !== epoch.current
    );
    setExporting(true);
    try {
      const raw = await api<unknown>("audit.export", auditPayload(applied, EXPORT_LIMIT), controller.signal);
      if (stale()) return;
      const parsed = parseAuditExport(raw);
      if (stale()) return;
      const url = URL.createObjectURL(new Blob(["\uFEFF", parsed.csv], { type: "text/csv;charset=utf-8" }));
      activeUrls.current.add(url);
      const filename = `rete-audit-${applied.from}-${applied.to}.csv`;
      const result: AuditExportResult = {
        url, filename, count: parsed.count, total: parsed.total, truncated: parsed.truncated,
      };
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.rel = "noopener";
      link.style.display = "none";
      document.body.appendChild(link);
      try {
        link.click();
      } finally {
        link.remove();
      }
      if (stale()) {
        URL.revokeObjectURL(url);
        activeUrls.current.delete(url);
        return;
      }
      setExportResult(result);
    } catch (err: unknown) {
      const current =
        alive.current &&
        myExportUserGen === exportUserGen.current &&
        myUserGen === userQueryGen.current;
      if (current && staleIdentityKind(err) !== null) {
        resetScope(errorMessage(null, ko, "export"));
        return;
      }
      if (current && myEpoch === epoch.current && isAuthFailure(err)) {
        failAuth(errorMessage(err, ko, "export"));
        return;
      }
      if (isAbort(err) || stale()) return;
      if (isAuthFailure(err)) {
        failAuth(errorMessage(err, ko, "export"));
        return;
      }
      setExportError(errorMessage(err, ko, "export"));
    } finally {
      gateSignal?.removeEventListener("abort", abortFromGate);
      if (exportAbort.current === controller) {
        exportAbort.current = null;
        if (!stale()) setExporting(false);
      }
    }
  };

  const field = (key: keyof Draft, label: string, type: "datetime-local" | "text", maxLength?: number) => {
    const id = `${baseId}-${key}`;
    const className = type === "datetime-local" ? "ins-field ins-field--datetime" : "ins-field";
    return (
      <div className={className} key={key}>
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

  const visibleItems = scopeReady ? items : [];
  const visibleNext = scopeReady ? next : null;
  const visibleAsOf = scopeReady ? asOf : null;
  const visibleTotal = scopeReady ? total : null;
  const visibleEvents = scopeReady ? events : [];
  const visibleError = scopeReady ? error : null;
  const visibleExportResult = scopeReady && exportUsable ? exportResult : null;
  const visibleExportError = scopeReady ? exportError : null;
  const visibleFilterError = scopeReady ? filterError : null;
  const visibleLoading = scopeReady ? loading : applied !== null;
  const showSummary = scopeReady && (visibleAsOf !== null || visibleTotal !== null || visibleEvents.length > 0);

  return (
    <section className="ins-root" aria-labelledby={titleId} data-mode="audit">
      <header className="ins-head">
        <div className="ins-head-main">
          <div className="ins-head-titles">
            <h1 id={titleId} className="ins-title">{ko ? "감사 로그" : "Audit log"}</h1>
            <p className="ins-sub">
              {ko ? "선택한 범위에 기록된 활동을 검토합니다." : "Review activity recorded in the selected scope."}
            </p>
          </div>
        </div>
        <button
          type="button"
          className="ins-btn ins-btn--primary"
          onClick={() => { void onExport(); }}
          disabled={
            !applied ||
            exporting ||
            visibleLoading ||
            visibleError !== null ||
            authFailed ||
            !scopeReady ||
            !exportUsable
          }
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
        <button type="submit" className="ins-btn ins-filters__submit" disabled={visibleLoading}>
          {ko ? "조회" : "Apply"}
        </button>
      </form>

      {visibleFilterError && <p className="ins-msg ins-msg--error" role="alert">{visibleFilterError}</p>}
      {visibleExportError && <p className="ins-msg ins-msg--error" role="alert">{visibleExportError}</p>}
      {visibleExportResult && (
        <div className="ins-export">
          <p className="ins-msg" role="status">{describeExport(visibleExportResult, ko)}</p>
          <a
            className="ins-btn ins-download"
            href={visibleExportResult.url}
            download={visibleExportResult.filename}
            rel="noopener"
            onClick={(event) => {
              if (!exportGuard.gate) return;
              const current = exportGuard.gate.getSnapshot();
              if (!current.usable || current.signal.aborted) event.preventDefault();
            }}
          >
            {downloadLabel(visibleExportResult, ko)}
          </a>
        </div>
      )}
      {visibleError && (
        <div className="ins-msg ins-msg--error" role="alert">
          <span>{visibleError}</span>
          <button
            type="button"
            className="ins-btn"
            onClick={onRetry}
          >
            {ko ? "다시 시도" : "Retry"}
          </button>
        </div>
      )}

      {showSummary && (
        <section className="ins-audit-scope" aria-label={ko ? "감사 범위 요약" : "Audit scope summary"}>
          <p className="ins-scope-total">
            {ko ? "전체 일치 기록" : "Total matching entries"}{" "}
            <strong>{fmtNumber(visibleTotal, ko)}</strong>
          </p>
          <div className="ins-events">
            <h2 className="ins-events-title">{ko ? "범위 내 이벤트" : "Events in scope"}</h2>
            {visibleEvents.length > 0 ? (
              <ul className="ins-event-list">
                {visibleEvents.map((entry, index) => (
                  <li key={`${entry.event}-${index}`} className="ins-event-count">
                    <span className="ins-event">{entry.event || "—"}</span>
                    <span className="ins-event-n">{fmtNumber(entry.count, ko)}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="ins-meta">{ko ? "범위 내 이벤트가 없습니다." : "No events in scope."}</p>
            )}
          </div>
        </section>
      )}

      <div
        className="ins-table-wrap"
        role="region"
        tabIndex={0}
        aria-label={ko ? "감사 기록" : "Audit entries"}
        aria-busy={visibleLoading}
      >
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
            {visibleItems.length === 0 ? (
              <tr>
                <td colSpan={5} className="ins-empty">
                  {visibleLoading
                    ? (ko ? "불러오는 중…" : "Loading…")
                    : visibleError
                      ? (ko ? "기록을 표시할 수 없습니다." : "Entries unavailable.")
                      : (ko ? "감사 기록이 없습니다." : "No audit entries.")}
                </td>
              </tr>
            ) : visibleItems.map((item) => (
              <tr key={item.id}>
                <td className="ins-nowrap">{fmtDateTime(item.at, ko)}</td>
                <td title={item.actor || undefined}>{item.actor || "—"}</td>
                <td><span className="ins-event">{item.event || "—"}</span></td>
                <td title={item.target || undefined}>
                  <span style={{ overflowWrap: "anywhere" }}>{item.target || "—"}</span>
                  {item.group !== null && item.group.trim() !== "" && (
                    <span style={{ display: "block", overflowWrap: "anywhere" }}>
                      {ko ? "그룹" : "Group"}{": "}
                      <span title={item.group}>{item.group}</span>
                    </span>
                  )}
                </td>
                <td className="ins-summary" title={item.summary || undefined}>{item.summary || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <footer className="ins-foot">
        <span className="ins-meta">
          {ko ? "기준 시각" : "As of"} {fmtDateTime(visibleAsOf, ko)}
          {visibleLoading && visibleItems.length > 0 ? (ko ? " · 불러오는 중…" : " · Loading…") : ""}
        </span>
        <div className="ins-pager">
          <button
            type="button"
            className="ins-btn"
            onClick={() => {
              userQueryGen.current += 1;
              beginQuery();
              setCursors((prev) => prev.slice(0, -1));
            }}
            disabled={!scopeReady || visibleLoading || cursors.length === 0}
          >
            {ko ? "이전" : "Previous"}
          </button>
          <button
            type="button"
            className="ins-btn"
            onClick={() => {
              if (visibleNext === null) return;
              userQueryGen.current += 1;
              beginQuery();
              setCursors((prev) => [...prev, visibleNext]);
            }}
            disabled={!scopeReady || visibleLoading || visibleNext === null}
          >
            {ko ? "다음" : "Next"}
          </button>
        </div>
      </footer>
    </section>
  );
}

/* ---------- analytics ---------- */

function departmentLabel(dept: DepartmentStat, ko: boolean): string {
  const syntheticUnassigned = dept.id === "unassigned" &&
    (dept.label === "Unassigned" || dept.label === "unassigned");
  return syntheticUnassigned && ko ? "미배정" : dept.label;
}

function DepartmentRow({ dept, ko }: { dept: DepartmentStat; ko: boolean }) {
  const total = dept.total;
  const normal = dept.normal;
  const unknown = dept.unknown;
  const overdue = dept.overdue;
  const label = departmentLabel(dept, ko);
  const hasTotal = total !== null && total > 0;
  const clampCount = (value: number | null): number | null => {
    if (total === null || total <= 0 || value === null || !Number.isFinite(value)) return null;
    return Math.min(Math.max(value, 0), total);
  };
  const normalCount = clampCount(normal);
  const unknownCount = clampCount(unknown);
  const overdueCount = clampCount(overdue);
  const evaluated = normal !== null && normal >= 0 && overdue !== null && overdue >= 0
    ? normal + overdue
    : null;
  const normalShare = evaluated !== null && evaluated > 0 && normal !== null
    ? normal / evaluated
    : null;
  const evaluatedFraction = `${fmtNumber(normal, ko)}/${fmtNumber(evaluated, ko)}`;
  const rateLabel = `${fmtPercent(normalShare, ko)} ${ko ? "평가된 보고 중 정상" : "normal reports of evaluated"} (${evaluatedFraction})`;
  const width = (count: number | null): number => (
    hasTotal && total !== null && count !== null ? (count / total) * 100 : 0
  );
  const normalWidth = width(normalCount);
  const unknownWidth = width(unknownCount);
  const overdueWidth = width(overdueCount);
  const hasBar = hasTotal && (normalCount !== null || unknownCount !== null || overdueCount !== null);
  const barLabel = `${label}: ${rateLabel}, ${ko ? "정상" : "normal"} ${fmtNumber(normal, ko)}, ${ko ? "미확인" : "unknown"} ${fmtNumber(unknown, ko)}, ${ko ? "지연" : "overdue"} ${fmtNumber(overdue, ko)}, ${ko ? "전체" : "total"} ${fmtNumber(total, ko)}`;
  return (
    <li className="ins-dept">
      <div className="ins-dept-top">
        <span className="ins-dept-name">{label}</span>
        <span className="ins-dept-counts">
          <span className="ins-dept-rate">{rateLabel}</span>
          {" · "}{ko ? "정상" : "Normal"} {fmtNumber(normal, ko)}
          {" · "}{ko ? "미확인" : "Unknown"} {fmtNumber(unknown, ko)}
          {" · "}{ko ? "지연" : "Overdue"} {fmtNumber(overdue, ko)}
          {" · "}{ko ? "전체" : "Total"} {fmtNumber(total, ko)}
        </span>
      </div>
      <div className="ins-bar" role="img" aria-label={barLabel}>
        {hasBar ? (
          <>
            {normalWidth > 0 && <span className="ins-bar-seg ins-bar-seg--normal" style={{ width: `${normalWidth}%` }} />}
            {unknownWidth > 0 && <span className="ins-bar-seg ins-bar-seg--unknown" style={{ width: `${unknownWidth}%` }} />}
            {overdueWidth > 0 && <span className="ins-bar-seg ins-bar-seg--overdue" style={{ width: `${overdueWidth}%` }} />}
          </>
        ) : <span className="ins-bar-empty" />}
      </div>
    </li>
  );
}

function StatusLegend({ ko }: { ko: boolean }) {
  return (
    <ul className="ins-legend" aria-hidden="true">
      <li><span className="ins-dot ins-dot--normal" />{ko ? "정상" : "Normal"}</li>
      <li><span className="ins-dot ins-dot--unknown" />{ko ? "미확인" : "Unknown"}</li>
      <li><span className="ins-dot ins-dot--overdue" />{ko ? "지연" : "Overdue"}</li>
    </ul>
  );
}

type StatusChartProps = {
  readonly titleId: string;
  readonly noteId: string;
  readonly title: string;
  readonly note: string;
  readonly rows: readonly DepartmentStat[];
  readonly loading: boolean;
  readonly emptyText: string;
  readonly rowKeyPrefix: string;
  readonly ko: boolean;
};

function StatusChart({
  titleId, noteId, title, note, rows, loading, emptyText, rowKeyPrefix, ko,
}: StatusChartProps) {
  return (
    <section className="ins-depts" aria-labelledby={titleId} aria-describedby={noteId}>
      <div className="ins-depts-head">
        <h2 id={titleId} className="ins-subtitle">{title}</h2>
        <StatusLegend ko={ko} />
      </div>
      <p id={noteId} className="ins-panel-sub">{note}</p>
      {rows.length > 0 ? (
        <ul className="ins-dept-list">
          {rows.map((dept) => (
            <DepartmentRow key={`${rowKeyPrefix}-${dept.id}`} dept={dept} ko={ko} />
          ))}
        </ul>
      ) : (
        <p className="ins-empty ins-empty--inline">
          {loading ? (ko ? "불러오는 중…" : "Loading…") : emptyText}
        </p>
      )}
    </section>
  );
}

function AnalyticsView({ ko }: { ko: boolean }) {
  const api = useConsoleApi();
  const revision = useConsoleRevision();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const [data, setData] = useState<AnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [scopeApi, setScopeApi] = useState(() => api);
  const [scopeRevision, setScopeRevision] = useState(() => revision);
  const alive = useRef(true);
  const epoch = useRef(0);
  const requestAbort = useRef<AbortController | null>(null);

  const clearAnalytics = useCallback(() => {
    epoch.current += 1;
    requestAbort.current?.abort();
    requestAbort.current = null;
    setData(null);
    setLoading(false);
    setError(null);
  }, []);

  useEffect(() => {
    clearAuditStaleStop();
    alive.current = true;
    return () => {
      alive.current = false;
      epoch.current += 1;
      requestAbort.current?.abort();
    };
  }, []);

  const scopeReady = scopeApi === api && scopeRevision === revision;

  useEffect(() => {
    if (scopeReady) return;
    clearAnalytics();
    setLoading(true);
    setScopeApi(() => api);
    setScopeRevision(revision);
  }, [api, revision, scopeReady, clearAnalytics]);

  useEffect(() => {
    if (!scopeReady) return;
    const controller = new AbortController();
    requestAbort.current = controller;
    const myEpoch = epoch.current;
    setLoading(true);
    setError(null);
    api<unknown>("analytics.read", {}, controller.signal)
      .then((raw) => {
        if (controller.signal.aborted || !alive.current || myEpoch !== epoch.current) return;
        setData(parseAnalytics(raw));
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted || isAbort(err) || !alive.current || myEpoch !== epoch.current) return;
        if (staleIdentityKind(err) !== null) {
          clearAnalytics();
          setError(errorMessage(null, ko, "analytics"));
          return;
        }
        if (isAuthFailure(err)) {
          const message = errorMessage(err, ko, "analytics");
          clearAnalytics();
          setError(message);
          return;
        }
        if (conflictKind(err) !== null) {
          const message = errorMessage(err, ko, "analytics");
          clearAnalytics();
          setError(message);
          return;
        }
        setError(errorMessage(err, ko, "analytics"));
      })
      .finally(() => {
        if (requestAbort.current === controller) requestAbort.current = null;
        if (!controller.signal.aborted && myEpoch === epoch.current && alive.current) setLoading(false);
      });
    return () => {
      controller.abort();
      if (requestAbort.current === controller) requestAbort.current = null;
    };
  }, [scopeReady, api, ko, reload, clearAnalytics]);

  const currentData = scopeReady ? data : null;
  const currentLoading = scopeReady ? loading : true;
  const currentError = scopeReady ? error : null;
  const version = currentData?.version ?? null;
  const vMet = version?.met ?? null;
  const vTotal = version?.total ?? null;
  const vUnknown = version?.unknown ?? null;
  const versionRatio = vTotal !== null && vTotal > 0 && vMet !== null && vMet >= 0
    ? Math.min(1, vMet / vTotal)
    : null;
  let versionSubtitle: string;
  if (vTotal === null) {
    versionSubtitle = ko ? "평가 대상 알 수 없음" : "Eligible total unknown";
  } else if (vTotal <= 0) {
    versionSubtitle = ko ? "평가 가능한 대상 없음" : "No eligible targets";
  } else {
    versionSubtitle = `${fmtNumber(vMet, ko)} / ${fmtNumber(vTotal, ko)}`;
  }
  const relayKnown = currentData !== null && currentData.relay.meanMs !== null &&
    currentData.relay.samples !== null && currentData.relay.samples > 0
    ? currentData.relay.meanMs
    : null;
  const groups = currentData?.sessions.groups ?? null;
  const participants = currentData?.sessions.participants ?? null;
  const guests = currentData?.sessions.guests ?? null;
  const showError = currentError !== null;
  const showStale = !showError && currentData?.stale === true;
  const statusLoading = currentLoading && currentData === null;
  const groupRows = currentData?.departments ?? [];
  const departmentRows = currentData?.organizationDepartments ?? null;
  const groupNote = departmentRows !== null
    ? (ko
        ? "각 기기 그룹의 정상 보고 현황을 표시합니다."
        : "Rows show normal report status by device group.")
    : (ko
        ? "조직 부서 매핑은 제공되지 않으며, 각 기기 그룹의 정상 보고 현황을 표시합니다."
        : "Organizational department mapping is unavailable; rows show normal report status by device group.");

  return (
    <section className="ins-root" aria-labelledby={titleId} data-mode="analytics">
      <header className="ins-head">
        <div className="ins-head-main">
          <div className="ins-head-titles">
            <h1 id={titleId} className="ins-title">
              {ko ? "리소스 및 연결 현황" : "Resource and connection status"}
            </h1>
            <p className="ins-sub">
              {ko
                ? "선택한 범위의 리소스 및 연결 상태를 확인합니다."
                : "Review resource and connection status for the selected scope."}
            </p>
          </div>
          <span className="ins-meta">{ko ? "기준 시각" : "As of"} {fmtDateTime(currentData?.asOf ?? null, ko)}</span>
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
            disabled={currentLoading}
            aria-busy={currentLoading}
          >
            {currentLoading ? (ko ? "새로고침 중…" : "Refreshing…") : (ko ? "새로고침" : "Refresh")}
          </button>
        </div>
      </header>

      {currentError && <p className="ins-msg ins-msg--error" role="alert">{currentError}</p>}

      <div className="ins-panels" aria-busy={currentLoading}>
        <section className="ins-panel" aria-labelledby={`${baseId}-version`}>
          <h2 id={`${baseId}-version`} className="ins-panel-label">{ko ? "버전 준수율" : "Version compliance"}</h2>
          <p className="ins-panel-value">{fmtPercent(versionRatio, ko)}</p>
          <p className="ins-panel-sub">
            {versionSubtitle}
            {vUnknown !== null ? ` · ${ko ? "미확인" : "Unknown"} ${fmtNumber(vUnknown, ko)}` : ""}
          </p>
        </section>
        <section className="ins-panel" aria-labelledby={`${baseId}-relay`}>
          <h2 id={`${baseId}-relay`} className="ins-panel-label">{ko ? "평균 릴레이 RTT" : "Mean relay RTT"}</h2>
          <p className="ins-panel-value">{relayKnown !== null ? `${fmtNumber(relayKnown, ko)} ms` : "—"}</p>
          <p className="ins-panel-sub">
            {currentData !== null && currentData.relay.samples !== null
              ? (ko ? `표본 ${fmtNumber(currentData.relay.samples, ko)}개` : `${fmtNumber(currentData.relay.samples, ko)} samples`)
              : (ko ? "표본 알 수 없음" : "Samples unknown")}
          </p>
        </section>
        <section
          className="ins-panel"
          aria-labelledby={`${baseId}-sessions`}
          aria-describedby={`${baseId}-sessions-note`}
        >
          <h2 id={`${baseId}-sessions`} className="ins-panel-label">
            {ko ? "동시 활성 그룹 세션" : "Concurrent group sessions"}
          </h2>
          <p className="ins-panel-value">{fmtNumber(groups, ko)}</p>
          <p id={`${baseId}-sessions-note`} className="ins-panel-sub">
            {ko
              ? "실시간 협업 룸 멤버십(실제 원격 세션 수 아님)"
              : "Live collaboration room membership (not actual remote sessions)"}
          </p>
          <p className="ins-panel-sub">
            {ko ? "참가자" : "Participants"} {fmtNumber(participants, ko)}
            {" · "}{ko ? "게스트" : "Guests"} {fmtNumber(guests, ko)}
          </p>
        </section>
      </div>

      {departmentRows !== null && (
        <StatusChart
          titleId={`${baseId}-departments`}
          noteId={`${baseId}-departments-note`}
          title={ko ? "부서별 보고 상태" : "Reporting status by department"}
          note={ko
            ? "조직 부서별 정상 보고 현황을 표시합니다."
            : "Rows show normal report status by organizational department."}
          rows={departmentRows}
          loading={statusLoading}
          emptyText={ko ? "부서 데이터가 없습니다." : "No department data."}
          rowKeyPrefix="department"
          ko={ko}
        />
      )}

      <StatusChart
        titleId={`${baseId}-depts`}
        noteId={`${baseId}-depts-note`}
        title={ko ? "기기 그룹별 보고 상태" : "Reporting status by device group"}
        note={groupNote}
        rows={groupRows}
        loading={statusLoading}
        emptyText={ko ? "기기 그룹 데이터가 없습니다." : "No device group data."}
        rowKeyPrefix="group"
        ko={ko}
      />
    </section>
  );
}

export function Insights({ ko, mode }: InsightsProps) {
  return mode === "audit" ? <AuditView ko={ko} /> : <AnalyticsView ko={ko} />;
}
