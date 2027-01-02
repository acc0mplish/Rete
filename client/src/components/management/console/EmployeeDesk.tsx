import { useEffect, useId, useRef, useState } from "react";
import type { ManagementSession } from "../contracts.ts";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./employeeDesk.css";

export type EmployeeDutyRole = "employee" | "delegate" | "viewer";

export type EmployeeDuty = {
  readonly role: EmployeeDutyRole;
  readonly version: number;
  readonly until: number | null;
  readonly grants: readonly string[];
  readonly devices: readonly string[];
  readonly pendingRevocation: boolean;
  readonly sites: readonly string[];
};

export type SessionDuty =
  | { readonly kind: "none" }
  | { readonly kind: "restricted"; readonly duty: EmployeeDuty; readonly clients?: boolean }
  | { readonly kind: "invalid" };

export type RestrictedDevicesMode = "employee" | "fleet" | "summary" | "forbidden";

type EmployeeDevice = {
  readonly id: string;
  readonly name: string;
  readonly site: { readonly id: string; readonly label: string };
  readonly generation: number;
  readonly os: string;
  readonly version: string;
  readonly reportState: string;
  readonly lastReportAt: string | null;
};

type DeskError = { readonly status: number; readonly code: string };

const DUTY_KEYS = ["devices", "grants", "pendingRevocation", "role", "sites", "until", "version"] as const;
const ROLE_LABELS: Readonly<Record<EmployeeDutyRole, readonly [string, string]>> = {
  employee: ["Employee", "직원"],
  delegate: ["Delegate", "위임자"],
  viewer: ["Viewer", "뷰어"],
};

function text(ko: boolean, en: string, kr: string): string {
  return ko ? kr : en;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseDuty(value: unknown): EmployeeDuty | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== DUTY_KEYS.length || !DUTY_KEYS.every((key) => Object.hasOwn(value, key))) return null;
  const { role, version, until, grants, devices, pendingRevocation, sites } = value;
  if (role !== "employee" && role !== "delegate" && role !== "viewer") return null;
  if (typeof version !== "number" || !Number.isFinite(version) || version < 1) return null;
  if (!(until === null || (typeof until === "number" && Number.isFinite(until)))) return null;
  if (!isStringArray(grants) || !isStringArray(devices) || !isStringArray(sites)) return null;
  if (typeof pendingRevocation !== "boolean") return null;
  return {
    role,
    version,
    until,
    grants: [...grants],
    devices: [...devices],
    pendingRevocation,
    sites: [...sites],
  };
}

export function parseSessionDuty(session: ManagementSession): SessionDuty {
  const record: unknown = session;
  if (!isRecord(record) || !Object.hasOwn(record, "duty")) return { kind: "none" };
  const raw = record.duty;
  if (raw === undefined) return { kind: "none" };
  const duty = parseDuty(raw);
  if (duty === null) return { kind: "invalid" };
  const permissions = record.permissions;
  const clients = isRecord(permissions) && permissions.clients === true;
  return { kind: "restricted", duty, clients };
}

export function hasDutyGrant(duty: EmployeeDuty, grant: string): boolean {
  return duty.grants.includes(grant);
}

export function canSwitchOrganization(duty: EmployeeDuty): boolean {
  return duty.grants.some((grant) => grant === "organization" || grant === "org-switch" || grant === "organization-switch");
}

export function dutyUntilMillis(duty: EmployeeDuty): number | null {
  if (duty.until === null || !Number.isFinite(duty.until)) return null;
  return Math.abs(duty.until) < 100_000_000_000 ? duty.until * 1000 : duty.until;
}

export function isDutyExpired(duty: EmployeeDuty, now = Date.now()): boolean {
  const untilMs = dutyUntilMillis(duty);
  return untilMs !== null && now >= untilMs;
}

export function restrictedDevicesMode(state: SessionDuty, clientsAllowed?: boolean): RestrictedDevicesMode {
  if (state.kind !== "restricted") return "forbidden";
  const { duty } = state;
  if (duty.role === "employee") return "employee";
  if (duty.role === "delegate") return hasDutyGrant(duty, "reports") ? "fleet" : "summary";
  const clients = clientsAllowed ?? (state.clients === true);
  return hasDutyGrant(duty, "reports") || clients ? "fleet" : "forbidden";
}

export function canAccessRoute(state: SessionDuty, route: string, clientsAllowed?: boolean): boolean {
  if (state.kind === "none") return true;
  if (state.kind === "invalid") return route === "settings";
  if (route === "settings") return true;
  const { duty } = state;
  if (duty.role === "employee") return route === "devices";
  const canReachSupport = !duty.pendingRevocation && hasDutyGrant(duty, "support");
  if (duty.role === "delegate") {
    return route === "devices" || (route === "support" && canReachSupport);
  }
  const clients = clientsAllowed ?? (state.clients === true);
  return (route === "devices" && (hasDutyGrant(duty, "reports") || clients)) ||
    (route === "support" && canReachSupport);
}

function parseEmployeeDevice(value: unknown): EmployeeDevice | null {
  if (!isRecord(value)) return null;
  const { id, name, site, generation, os, version, reportState, lastReportAt } = value;
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof name !== "string") return null;
  if (!isRecord(site)) return null;
  if (typeof site.id !== "string" || site.id.length === 0 || typeof site.label !== "string") return null;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null;
  if (typeof os !== "string" || typeof version !== "string" || typeof reportState !== "string") return null;
  if (!(lastReportAt === null || typeof lastReportAt === "string")) return null;
  return {
    id,
    name,
    site: { id: site.id, label: site.label },
    generation,
    os,
    version,
    reportState,
    lastReportAt,
  };
}

function normalizeEmployeeList(value: unknown, duty: EmployeeDuty): readonly EmployeeDevice[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const assignedDevices = new Set(duty.devices);
  const assignedSites = new Set(duty.sites);
  const seen = new Set<string>();
  const devices: EmployeeDevice[] = [];
  for (const raw of value.items) {
    const item = parseEmployeeDevice(raw);
    if (item === null) return null;
    if (!assignedDevices.has(item.id) || !assignedSites.has(item.site.id)) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    devices.push(item);
  }
  return devices;
}

function describeDeskError(error: unknown): DeskError {
  if (error instanceof ConsoleError) {
    return {
      status: Number.isFinite(error.status) ? error.status : 0,
      code: typeof error.code === "string" && error.code.length > 0 ? error.code : "error",
    };
  }
  if (isRecord(error) && typeof error.status === "number" && typeof error.code === "string") {
    return { status: error.status, code: error.code || "error" };
  }
  return { status: 0, code: "network" };
}

function deskErrorMessage(error: DeskError, ko: boolean): string {
  const { status, code } = error;
  if (code === "invalid-response") {
    return text(ko, "The server returned an unexpected device list.", "서버가 예상하지 못한 기기 목록을 반환했습니다.");
  }
  if (code === "network" || (status === 0 && code !== "unexpected")) {
    return text(ko, "Could not reach the server. Check the connection and try again.", "서버에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.");
  }
  if (status === 400) {
    return text(ko, "The device list request was rejected because its contents were invalid.", "요청 내용이 올바르지 않아 기기 목록 요청이 거부되었습니다.");
  }
  if (status === 401) {
    return text(ko, "Your session has expired. Sign in again.", "세션이 만료되었습니다. 다시 로그인하세요.");
  }
  if (status === 403) {
    return text(ko, "Your assigned access does not allow this device list, or your access changed.", "배정된 권한으로 이 기기 목록에 접근할 수 없거나 접근 권한이 변경되었습니다.");
  }
  if (status === 404) {
    return text(ko, "The assigned device list is unavailable.", "배정된 기기 목록을 사용할 수 없습니다.");
  }
  if (status === 503) {
    return text(ko, "The server is temporarily unavailable.", "서버를 일시적으로 사용할 수 없습니다.");
  }
  return status > 0
    ? text(ko, `Request failed (${status}: ${code}).`, `요청에 실패했습니다 (${status}: ${code}).`)
    : text(ko, "The request failed. Try again.", "요청에 실패했습니다. 다시 시도하세요.");
}

function formatDateTime(ms: number, ko: boolean): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    }).format(date);
  } catch {
    return "—";
  }
}

function formatReportTime(value: string | null, ko: boolean): string {
  if (value === null) return "—";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return value;
  }
}

export function dutyRoleLabel(role: EmployeeDutyRole, ko: boolean): string {
  const labels = ROLE_LABELS[role];
  return ko ? labels[1] : labels[0];
}

function reportStateLabel(state: string, ko: boolean): string {
  const normalized = state.trim().toLowerCase();
  if (normalized.length === 0) return text(ko, "Report state unavailable", "보고 상태 확인 불가");
  switch (normalized) {
    case "normal":
      return text(ko, "Normal", "정상");
    case "delayed":
    case "delay":
      return text(ko, "Delayed", "지연");
    case "long-unreported":
    case "long_unreported":
    case "longunreported":
      return text(ko, "Long unreported", "장기 미보고");
    case "reported":
    case "reporting":
      return text(ko, "Reported", "보고됨");
    case "never-reported":
    case "never_reported":
    case "not-reported":
    case "not_reported":
    case "unreported":
    case "미보고":
      return text(ko, "Never reported", "미보고");
    case "stale":
    case "outdated":
      return text(ko, "Outdated", "오래된 보고");
    case "pending":
      return text(ko, "Pending report", "보고 대기");
    case "error":
    case "failed":
      return text(ko, "Report failed", "보고 실패");
    case "online":
      return text(ko, "Online", "온라인");
    case "offline":
      return text(ko, "Offline", "오프라인");
    case "unknown":
    case "알 수 없음":
    case "미확인":
      return text(ko, "Report state unavailable", "보고 상태 확인 불가");
    default: {
      const humanized = state.trim().replace(/[-_]+/g, " ").replace(/\s+/g, " ");
      return humanized.charAt(0).toUpperCase() + humanized.slice(1);
    }
  }
}

function versionLabel(version: string, ko: boolean): string {
  const trimmed = version.trim();
  const normalized = trimmed.toLowerCase();
  if (
    trimmed.length === 0 ||
    normalized === "unknown" ||
    normalized === "unavailable" ||
    normalized === "n/a" ||
    normalized === "none" ||
    normalized === "never-reported" ||
    trimmed === "—" ||
    trimmed === "-" ||
    trimmed === "미확인" ||
    trimmed === "알 수 없음"
  ) {
    return text(ko, "Version unavailable", "버전 확인 불가");
  }
  return trimmed;
}

function timeLimitLabel(untilMs: number | null, expired: boolean, ko: boolean): string {
  if (untilMs === null) return text(ko, "No time limit", "시간 제한 없음");
  if (expired) return text(ko, `Expired · ${formatDateTime(untilMs, ko)}`, `만료됨 · ${formatDateTime(untilMs, ko)}`);
  return text(ko, `Until ${formatDateTime(untilMs, ko)}`, `${formatDateTime(untilMs, ko)}까지`);
}

export function dutyTimeLimitLabel(duty: EmployeeDuty, ko: boolean): string {
  return timeLimitLabel(dutyUntilMillis(duty), isDutyExpired(duty), ko);
}

export type EmployeeDeskProps = {
  readonly session: ManagementSession;
  readonly duty: EmployeeDuty;
  readonly ko: boolean;
  readonly mode: "employee" | "summary";
  readonly sessionRevision?: string;
  readonly searchRequest?: number;
};

export function EmployeeDesk({
  session, duty, ko, mode, sessionRevision, searchRequest = 0,
}: EmployeeDeskProps) {
  const api = useConsoleApi();
  const titleId = useId();
  const scopeTitleId = useId();
  const workspaceTitleId = useId();
  const searchId = useId();
  const isEmployee = mode === "employee";
  const [items, setItems] = useState<readonly EmployeeDevice[] | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<DeskError | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [now, setNow] = useState<number>(() => Date.now());
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const dutyRef = useRef(duty);
  dutyRef.current = duty;

  const sessionKey = [
    sessionRevision ?? "",
    session.organization.id,
    session.principal.id,
    session.scopeRevision,
    duty.version,
    duty.role,
    duty.until ?? "",
    duty.pendingRevocation ? "1" : "0",
    duty.grants.join("\u001f"),
    duty.devices.join("\u001f"),
    duty.sites.join("\u001f"),
  ].join("|");
  const untilMs = dutyUntilMillis(duty);
  const expired = untilMs !== null && Math.max(now, Date.now()) >= untilMs;

  useEffect(() => {
    setNow(Date.now());
  }, [sessionKey, untilMs]);

  useEffect(() => {
    if (untilMs === null) return;
    const tick = () => setNow(Date.now());
    const remaining = untilMs - Date.now();
    let timeout: number | undefined;
    if (remaining > 0 && remaining <= 2_147_483_000) {
      timeout = window.setTimeout(tick, remaining + 5);
    }
    const interval = window.setInterval(tick, 30_000);
    return () => {
      window.clearInterval(interval);
      if (timeout !== undefined) window.clearTimeout(timeout);
    };
  }, [untilMs]);

  useEffect(() => {
    seqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    setItems(null);
    setSelectedId(null);
    setError(null);
    setQuery("");
    setLoading(false);
  }, [sessionKey]);

  useEffect(() => () => {
    seqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => {
    if (!isEmployee || expired) {
      if (expired) {
        seqRef.current += 1;
        abortRef.current?.abort();
        abortRef.current = null;
        setItems(null);
        setSelectedId(null);
        setError(null);
        setQuery("");
        setLoading(false);
      }
      return;
    }
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const raw = await api<unknown>("employee.list", {}, controller.signal);
        if (controller.signal.aborted || seq !== seqRef.current) return;
        const next = normalizeEmployeeList(raw, dutyRef.current);
        if (next === null) {
          setItems(null);
          setSelectedId(null);
          setError({ status: 0, code: "invalid-response" });
          return;
        }
        setItems(next);
        setSelectedId((prev) => (prev !== null && next.some((item) => item.id === prev) ? prev : null));
      } catch (caught) {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setItems(null);
        setSelectedId(null);
        setError(describeDeskError(caught));
      } finally {
        if (seq === seqRef.current) {
          setLoading(false);
          if (abortRef.current === controller) abortRef.current = null;
        }
      }
    })();
    return () => {
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
    };
  }, [sessionKey, isEmployee, expired, reloadTick, api]);

  useEffect(() => {
    if (searchRequest > 0 && isEmployee && !expired) searchRef.current?.focus();
  }, [searchRequest, isEmployee, expired]);

  useEffect(() => {
    if (!isEmployee) return;
    const onKey = (event: KeyboardEvent) => {
      if (expired) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isEmployee, expired]);

  const trimmedQuery = query.trim().toLowerCase();
  const filtered = items === null
    ? null
    : trimmedQuery.length === 0
      ? items
      : items.filter((item) => [
          item.id,
          item.name,
          item.site.id,
          item.site.label,
          String(item.generation),
          item.os,
          item.version,
          versionLabel(item.version, ko),
          item.reportState,
          reportStateLabel(item.reportState, ko),
          item.lastReportAt ?? "",
        ].some((field) => field.toLowerCase().includes(trimmedQuery)));
  const selected = filtered !== null && selectedId !== null
    ? filtered.find((item) => item.id === selectedId) ?? null
    : null;

  useEffect(() => {
    if (selectedId === null) return;
    if (filtered === null || !filtered.some((item) => item.id === selectedId)) {
      setSelectedId(null);
    }
  }, [filtered, selectedId]);

  const siteNames = new Map<string, string>();
  if (items !== null) {
    for (const item of items) {
      const label = item.site.label.trim();
      if (label.length > 0 && !siteNames.has(item.site.id)) siteNames.set(item.site.id, label);
    }
  }

  const closeDetails = () => {
    const closingId = selected?.id ?? selectedId;
    setSelectedId(null);
    if (closingId !== null) {
      const row = rowRefs.current.get(closingId);
      if (row) row.focus();
      else searchRef.current?.focus();
    }
  };

  const limitText = timeLimitLabel(untilMs, expired, ko);
  const roleText = dutyRoleLabel(duty.role, ko);
  const title = isEmployee
    ? text(ko, "My devices", "내 담당 기기")
    : text(ko, "Assigned work summary", "배정된 업무 요약");
  const noneText = text(ko, "None assigned", "배정 없음");

  return (
    <section
      className="rc-employee-desk"
      data-testid="employee-desk"
      data-mode={mode}
      data-expired={expired ? "true" : "false"}
      lang={ko ? "ko" : "en"}
      aria-labelledby={titleId}
      aria-busy={loading}
    >
      <header className="rc-employee-desk__head">
        <div className="rc-employee-desk__heading">
          <p className="rc-employee-desk__eyebrow">{text(ko, "Assigned profile", "배정된 프로필")}</p>
          <h1 id={titleId}>{title}</h1>
          <p className="rc-employee-desk__sub">{roleText} · {session.organization.label}</p>
        </div>
        <span
          className="rc-employee-desk__badge"
          data-tone={expired ? "expired" : untilMs === null ? "none" : "timed"}
          data-testid="employee-time-limit"
        >
          {limitText}
        </span>
      </header>

      {duty.pendingRevocation && (
        <div className="rc-employee-desk__notice" role="status" data-tone="pending" data-testid="employee-pending-revocation">
          {text(ko, "Access revocation is pending. Your assigned scope may change or end soon.", "접근 권한 해제가 대기 중입니다. 배정된 범위가 곧 변경되거나 종료될 수 있습니다.")}
        </div>
      )}

      {expired && (
        <div className="rc-employee-desk__notice" role="status" data-tone="expired" data-testid="employee-expired">
          {text(ko, "The time limit for this profile has ended. Loaded device data and selections are cleared.", "이 프로필의 이용 시간이 종료되었습니다. 불러온 기기 데이터와 선택이 지워졌습니다.")}
        </div>
      )}

      <section className="rc-employee-desk__card" aria-labelledby={scopeTitleId}>
        <h2 id={scopeTitleId}>{text(ko, "Assigned scope", "배정된 범위")}</h2>
        <dl className="rc-employee-desk__facts">
          <div>
            <dt>{text(ko, `Sites (${duty.sites.length})`, `사업장 (${duty.sites.length})`)}</dt>
            <dd>
              {duty.sites.length === 0 ? noneText : (
                <ul className="rc-employee-desk__scope-list" data-testid="employee-assigned-sites">
                  {duty.sites.map((siteId, index) => {
                    const siteName = siteNames.get(siteId);
                    return (
                      <li key={`${siteId}:${index}`}>
                        {siteName !== undefined && siteName !== siteId ? <span>{siteName} </span> : null}
                        <code>{siteId}</code>
                      </li>
                    );
                  })}
                </ul>
              )}
            </dd>
          </div>
          <div>
            <dt>{text(ko, `Devices (${duty.devices.length})`, `기기 (${duty.devices.length})`)}</dt>
            <dd>
              {duty.devices.length === 0 ? noneText : (
                <ul className="rc-employee-desk__scope-list" data-testid="employee-assigned-devices">
                  {duty.devices.map((deviceId, index) => (
                    <li key={`${deviceId}:${index}`}><code>{deviceId}</code></li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
        </dl>
      </section>

      {isEmployee && !expired && (
        <section className="rc-employee-desk__card rc-employee-desk__workspace" aria-labelledby={workspaceTitleId}>
          <header className="rc-employee-desk__toolbar">
            <h2 id={workspaceTitleId}>{text(ko, "My devices", "내 담당 기기")}</h2>
            <button
              type="button"
              className="rc-employee-desk__button"
              data-testid="employee-reload"
              disabled={loading}
              onClick={() => setReloadTick((value) => value + 1)}
            >
              {loading ? text(ko, "Loading…", "불러오는 중…") : text(ko, "Reload", "새로고침")}
            </button>
          </header>

          <div className="rc-employee-desk__search">
            <label htmlFor={searchId}>{text(ko, "Search assigned devices", "배정된 기기 검색")}</label>
            <input
              ref={searchRef}
              id={searchId}
              data-testid="employee-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={text(ko, "Search by name, ID, site, OS, or report state", "이름, ID, 사업장, OS 또는 보고 상태로 검색")}
              autoComplete="off"
              spellCheck={false}
            />
          </div>

          {loading && items === null && (
            <p className="rc-employee-desk__muted" role="status" data-testid="employee-loading">
              {text(ko, "Loading assigned devices…", "배정된 기기 불러오는 중…")}
            </p>
          )}

          {error !== null && (
            <div className="rc-employee-desk__error" role="alert" data-testid="employee-error">
              <p>{deskErrorMessage(error, ko)}</p>
              <button
                type="button"
                className="rc-employee-desk__button"
                data-testid="employee-retry"
                disabled={loading}
                onClick={() => setReloadTick((value) => value + 1)}
              >
                {text(ko, "Try again", "다시 시도")}
              </button>
            </div>
          )}

          {!loading && error === null && items !== null && items.length === 0 && (
            <p className="rc-employee-desk__muted" role="status" data-testid="employee-empty">
              {text(ko, "No devices were returned for your assigned scope.", "배정된 범위에 대해 반환된 기기가 없습니다.")}
            </p>
          )}

          {!loading && error === null && items !== null && items.length > 0 && filtered !== null && filtered.length === 0 && (
            <p className="rc-employee-desk__muted" role="status" data-testid="employee-no-results">
              {text(ko, "No returned devices match your search.", "검색과 일치하는 반환된 기기가 없습니다.")}
            </p>
          )}

          {items !== null && filtered !== null && filtered.length > 0 && (
            <div className="rc-employee-desk__grid">
              <ul className="rc-employee-desk__list" aria-label={text(ko, "Returned assigned devices", "반환된 배정 기기")}>
                {filtered.map((item) => (
                  <li key={item.id}>
                    <button
                      ref={(node) => {
                        if (node === null) rowRefs.current.delete(item.id);
                        else rowRefs.current.set(item.id, node);
                      }}
                      type="button"
                      className="rc-employee-desk__row"
                      aria-pressed={selectedId === item.id}
                      data-testid="employee-device"
                      data-device-id={item.id}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <span className="rc-employee-desk__row-name">{item.name}</span>
                      <span className="rc-employee-desk__row-meta">
                        {item.site.label} · {item.os} · {versionLabel(item.version, ko)}
                      </span>
                      <span className="rc-employee-desk__row-state">{reportStateLabel(item.reportState, ko)}</span>
                    </button>
                  </li>
                ))}
              </ul>

              {selected !== null ? (
                <section className="rc-employee-desk__details" data-testid="employee-device-details" aria-label={text(ko, "Device details", "기기 세부 정보")}>
                  <header className="rc-employee-desk__details-head">
                    <h3>{selected.name}</h3>
                    <button
                      type="button"
                      className="rc-employee-desk__button"
                      data-testid="employee-details-close"
                      aria-label={text(ko, "Close device details", "기기 세부 정보 닫기")}
                      onClick={closeDetails}
                    >
                      {text(ko, "Close", "닫기")}
                    </button>
                  </header>
                  <dl className="rc-employee-desk__facts">
                    <div><dt>{text(ko, "Device ID", "기기 ID")}</dt><dd><code>{selected.id}</code></dd></div>
                    <div><dt>{text(ko, "Site", "사업장")}</dt><dd>{selected.site.label} <span className="rc-employee-desk__tag">{selected.site.id}</span></dd></div>
                    <div><dt>{text(ko, "Generation", "세대")}</dt><dd>{selected.generation}</dd></div>
                    <div><dt>{text(ko, "OS", "운영체제")}</dt><dd>{selected.os}</dd></div>
                    <div><dt>{text(ko, "Version", "버전")}</dt><dd>{versionLabel(selected.version, ko)}</dd></div>
                    <div><dt>{text(ko, "Report state", "보고 상태")}</dt><dd>{reportStateLabel(selected.reportState, ko)}</dd></div>
                    <div>
                      <dt>{text(ko, "Last report", "마지막 보고")}</dt>
                      <dd>
                        {selected.lastReportAt === null
                          ? "—"
                          : <time dateTime={selected.lastReportAt}>{formatReportTime(selected.lastReportAt, ko)}</time>}
                      </dd>
                    </div>
                  </dl>
                  <p className="rc-employee-desk__muted">
                    {text(ko, "Shown from the latest returned list fields; this is not live status.", "반환된 최신 목록 필드 기준이며 실시간 상태가 아닙니다.")}
                  </p>
                </section>
              ) : (
                <p className="rc-employee-desk__muted" data-testid="employee-select-hint">
                  {text(ko, "Select a returned device to see its details.", "반환된 기기를 선택하면 세부 정보를 볼 수 있습니다.")}
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {!isEmployee && !expired && (
        <section className="rc-employee-desk__card" data-testid="employee-work-summary">
          <h2>{text(ko, "Assigned work summary", "배정된 업무 요약")}</h2>
          <p className="rc-employee-desk__muted">
            {text(ko, "Only the assigned scope from this profile is shown. Tasks and live status are not inferred.", "이 프로필에 배정된 범위만 표시합니다. 업무나 실시간 상태를 추정하지 않습니다.")}
          </p>
          <dl className="rc-employee-desk__facts">
            <div><dt>{text(ko, "Role", "역할")}</dt><dd>{roleText}</dd></div>
            <div><dt>{text(ko, "Assigned sites", "배정된 사업장")}</dt><dd>{duty.sites.length}</dd></div>
            <div><dt>{text(ko, "Assigned devices", "배정된 기기")}</dt><dd>{duty.devices.length}</dd></div>
            <div><dt>{text(ko, "Time limit", "시간 제한")}</dt><dd>{limitText}</dd></div>
            <div>
              <dt>{text(ko, "Revocation", "권한 해제")}</dt>
              <dd>{duty.pendingRevocation ? text(ko, "Pending", "대기 중") : text(ko, "Not pending", "대기 중 아님")}</dd>
            </div>
          </dl>
          {duty.pendingRevocation && (
            <p className="rc-employee-desk__muted" data-testid="employee-summary-pending">
              {text(ko, "Revocation is pending. Access may change or end soon, and assigned views such as support tickets can be restricted until it completes.", "권한 해제가 대기 중입니다. 접근 범위가 곧 변경되거나 종료될 수 있으며, 지원 티켓 등 배정된 화면은 해제가 완료될 때까지 제한될 수 있습니다.")}
            </p>
          )}
        </section>
      )}
    </section>
  );
}
