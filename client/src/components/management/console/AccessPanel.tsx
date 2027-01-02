import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type ButtonHTMLAttributes, type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./accessPanel.css";

type Role = "admin" | "viewer" | "delegate" | "employee" | "disabled";
type EditRole = Exclude<Role, "admin">;
type RevocationCause = "assignment-change" | "binding-change" | "expiry" | "identity-change";
type RevocationEvent = {
  at: number; version: number; cause: RevocationCause;
  siteCount: number; deviceCount: number; grantCount: number;
};
type Member = {
  id: string; label: string; email: string | null; team: string | null; role: Role;
  sites: string[]; configuredSites: string[]; devices: string[]; until: number | null;
  version: number; grants: string[]; pendingRevocation: boolean;
  revocationEvents?: RevocationEvent[];
};
type Site = { id: string; label: string };
type Device = { id: string; name: string; site: string; generation: number };
type AccessData = { members: Member[]; sites: Site[]; devices: Device[]; auditProjectionPending?: boolean };
type Draft = { role: EditRole; sites: string[]; devices: Record<string, number>; until: string; grants: string[] };
type DraftBaseline = {
  memberId: string; version: number; policyKey: string; draftKey: string; boundDevices: Record<string, number>;
};
type DriftReason = "member-missing" | "version" | "policy" | "device-generation";
type SetPayload = {
  id: string; version: number; role: EditRole; sites: string[];
  devices: { id: string; generation: number }[]; until: number | null; grants: string[];
};
type ErrorInfo = { status: number; code: string };
type IssueKind = "conflict" | "auth" | "error" | "invalid";
type SiteChoice = { id: string; label: string; known: boolean };
type Copy = { ko: string; en: string };

const ROLES: Role[] = ["admin", "viewer", "delegate", "employee", "disabled"];
const EDIT_ROLES: EditRole[] = ["viewer", "delegate", "employee", "disabled"];
const GRANT_KEYS = ["reports", "audit", "support"] as const;
const ROLE_LABEL: Record<Role, Copy> = {
  admin: { ko: "관리자", en: "Administrator" }, viewer: { ko: "뷰어", en: "Viewer" },
  delegate: { ko: "위임자", en: "Delegate" }, employee: { ko: "직원", en: "Employee" },
  disabled: { ko: "비활성", en: "Disabled" },
};
const ROLE_DESC: Record<EditRole, Copy> = {
  viewer: { ko: "사이트 범위의 읽기 접근입니다. 위임 권한과 기기 배정은 없습니다.", en: "Site-scoped read access. No delegate permissions or device assignments." },
  delegate: { ko: "선택한 사이트 범위에서 지정한 위임 권한만 부여합니다. 미래 만료 시각이 필수입니다.", en: "Site-scoped delegate permissions only. A future expiration is required." },
  employee: { ko: "선택한 사이트 안의 정확한 기기에만 배정합니다. 등록된 세대만 유효하며 추가·미검증 세대는 거부됩니다.", en: "Exact devices in the selected sites only. Enrolled generations only; extra or unverified generations are denied." },
  disabled: { ko: "레지스트리 권한을 즉시 제거합니다(기존 세션 포함). 초대와 계정 관리는 IdP가 관리합니다.", en: "Removes registry authority immediately, including existing sessions. Invitations and accounts are managed by your IdP." },
};
const GRANT_LABEL: Record<string, Copy> = {
  reports: { ko: "보고서", en: "Reports" }, audit: { ko: "감사", en: "Audit" }, support: { ko: "지원", en: "Support" },
};
const REVOCATION_CAUSES: readonly RevocationCause[] = ["assignment-change", "binding-change", "expiry", "identity-change"];
const REVOCATION_EVENT_KEYS = ["at", "version", "cause", "siteCount", "deviceCount", "grantCount"] as const;
const MAX_REVOCATION_EVENTS = 4;
const MAX_EXPIRY_TIMER_MS = 2_147_483_647;
const MAX_EXPIRY_DEDUPE = 64;
const REVOCATION_CAUSE_LABEL: Record<RevocationCause, Copy> = {
  "assignment-change": { ko: "배정 변경", en: "Assignment change" },
  "binding-change": { ko: "바인딩 변경", en: "Binding change" },
  expiry: { ko: "만료", en: "Expiration" },
  "identity-change": { ko: "신원 변경", en: "Identity change" },
};
const ISSUE_COPY: Record<IssueKind, { ko: [string, string]; en: [string, string] }> = {
  conflict: {
    ko: ["다른 곳에서 접근 권한이 변경됨", "저장하기 전에 이 구성원의 기록이 서버에서 변경되었습니다. 최신 상태를 다시 불러오거나 저장하지 않고 취소하세요."],
    en: ["Access changed elsewhere", "This member changed on the server before your version was saved. Reload the latest state or back out without saving."],
  },
  auth: {
    ko: ["세션이 변경됨", "세션이 바뀌었거나 관리자 권한이 더 이상 없습니다. 다시 불러와 계속하세요. 변경이 적용되었다고 가정하지 마세요."],
    en: ["Session changed", "Your session changed or no longer has administrator access. Reload to continue; do not assume the change was applied."],
  },
  invalid: {
    ko: ["예상치 못한 서버 응답", "서버가 예상한 접근 목록 형식을 반환하지 않아 변경이 적용되었는지 확인하지 못했습니다. 변경이 이미 적용되었을 수 있으니 저장하기 전에 최신 접근 목록을 다시 불러와 확인하세요. 초안은 유지되며 저장 요청은 자동으로 다시 보내지 않습니다."],
    en: ["Unexpected server response", "The server did not return the expected access list, so whether the change was applied is unknown. The change may already be applied; reload the latest access list before saving. Your draft is kept and the console does not resend the save automatically."],
  },
  error: {
    ko: ["변경을 확인하지 못함", "서버 응답이 없거나 오류가 발생해 변경이 적용되었는지 확인하지 못했습니다. 변경이 이미 적용되었을 수 있으니 저장하기 전에 최신 접근 목록을 다시 불러와 확인하세요. 초안은 유지되며 저장 요청은 자동으로 다시 보내지 않습니다."],
    en: ["Change not confirmed", "The server did not respond or returned an error, so whether the change was applied is unknown. The change may already be applied; reload the latest access list before saving. Your draft is kept and the console does not resend the save automatically."],
  },
};
const DRIFT_COPY: Record<DriftReason, { ko: [string, string]; en: [string, string] }> = {
  "member-missing": {
    ko: ["구성원이 최신 목록에 없음", "이 구성원이 서버의 최신 접근 목록에 없습니다. 초안을 저장할 수 없습니다. 최신 상태를 불러오거나 취소하세요."],
    en: ["Member no longer listed", "This member is not in the latest access list from the server. The draft cannot be saved. Reload latest or cancel."],
  },
  version: {
    ko: ["다른 곳에서 변경됨", "이 초안을 연 뒤 서버의 구성원 버전이 변경되었습니다. 저장이 차단되었습니다. 최신 상태를 불러오면 초안이 새로 초기화됩니다."],
    en: ["Changed elsewhere", "The member's server version changed after you opened this draft. Saving is blocked. Reload latest to reset the draft from the server."],
  },
  policy: {
    ko: ["정책 바인딩 변경됨", "이 초안을 연 뒤 서버의 역할·범위·권한 구성이 변경되었습니다. 저장이 차단되었습니다. 최신 상태를 불러오면 초안이 새로 초기화됩니다."],
    en: ["Policy binding changed", "The member's role, scope, or permissions changed on the server after this draft opened. Saving is blocked. Reload latest to reset the draft."],
  },
  "device-generation": {
    ko: ["기기 세대 변경됨", "초안에 묶인 기기의 등록 세대가 서버에서 변경되었거나 사라졌습니다. 최신 세대를 임의로 쓰지 않도록 저장을 차단했습니다. 최신 상태를 불러오거나 취소하세요."],
    en: ["Device generation changed", "A device generation bound to this draft changed or disappeared on the server. Saving is blocked so the newest generation is not assumed. Reload latest or cancel."],
  },
};
const WARNINGS: { ko: [string, string]; en: [string, string] }[] = [
  {
    ko: ["즉시 적용", "저장 후 기존 세션을 포함한 모든 요청에 적용됩니다. 만료된 권한은 거부됩니다."],
    en: ["Immediate authority", "Applies to every request, including existing sessions. Expired assignments fail closed."],
  },
  {
    ko: ["호스트 철회 대기", "권한 제거는 즉시입니다. 호스트 확인 전에는 '호스트 철회 대기'로 표시되며, 이는 레지스트리 권한이 남아 있다는 뜻이 아닙니다."],
    en: ["Host withdrawal pending", "Authority removal is immediate. Until the host receipt arrives, 'Host withdrawal pending' may show; it does not mean registry access remains."],
  },
  {
    ko: ["미검증 세대", "직원 기기는 등록된 정확한 세대만 유효하며 추가·미검증 세대는 거부됩니다."],
    en: ["Unverified generations", "Employee devices are honored only at the exact enrolled generation; extra or unverified generations are denied."],
  },
  {
    ko: ["충돌 시", "다른 곳에서 먼저 변경되면 저장이 중단됩니다. 최신 상태를 다시 불러오거나 저장 없이 취소하세요."],
    en: ["On conflict", "If changed elsewhere first, saving stops. Reload the latest state or back out without saving."],
  },
];

function roleLabel(role: Role, ko: boolean) { return ROLE_LABEL[role][ko ? "ko" : "en"]; }
function grantLabel(grant: string, ko: boolean) { return GRANT_LABEL[grant]?.[ko ? "ko" : "en"] ?? grant; }
function causeLabel(cause: RevocationCause, ko: boolean) { return REVOCATION_CAUSE_LABEL[cause]?.[ko ? "ko" : "en"] ?? cause; }
function lostCountsLabel(event: RevocationEvent, ko: boolean) {
  if (ko) return `상실: 사이트 ${event.siteCount} · 기기 ${event.deviceCount} · 위임 권한 ${event.grantCount}`;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  return `Lost: ${plural(event.siteCount, "site", "sites")} · ${plural(event.deviceCount, "device", "devices")} · ${plural(event.grantCount, "grant", "grants")}`;
}
function errorInfo(err: unknown): ErrorInfo {
  if (err instanceof ConsoleError) {
    return { status: typeof err.status === "number" ? err.status : 0, code: typeof err.code === "string" ? err.code : "" };
  }
  const e = err && typeof err === "object" ? (err as { status?: unknown; code?: unknown }) : null;
  return {
    status: e && typeof e.status === "number" ? e.status : 0,
    code: e && typeof e.code === "string" ? e.code : "",
  };
}
function isConflictInfo(i: ErrorInfo) { return i.status === 409 || i.status === 412 || /conflict|version|stale/i.test(i.code); }
function isAuthInfo(i: ErrorInfo) {
  return i.status === 401 || i.status === 403 || /unauth|forbidden|session|stale.?identity|identity.?stale|identity.?changed|identity.?mismatch|principal|scope.?lo(st|ss)|scope.?changed|authority.?changed/i.test(i.code);
}
function isStaleAuthorityConflict(i: ErrorInfo) {
  return i.status === 409 && /scope|session/i.test(i.code);
}
function isUnavailableInfo(i: ErrorInfo) {
  return i.status === 404 || i.status === 405 || i.status === 501 || /not.?found|unknown.?action|unsupported|method|not.?implemented/i.test(i.code);
}
function isLossCount(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
function isRevocationEvent(v: unknown): v is RevocationEvent {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const e = v as Record<string, unknown>;
  const keys = Object.keys(e);
  if (keys.length !== REVOCATION_EVENT_KEYS.length) return false;
  if (!REVOCATION_EVENT_KEYS.every((key) => Object.prototype.hasOwnProperty.call(e, key))) return false;
  if (typeof e.at !== "number" || !Number.isSafeInteger(e.at) || e.at < 0 || e.at > 8_640_000_000_000_000) return false;
  if (typeof e.version !== "number" || !Number.isSafeInteger(e.version) || e.version < 0) return false;
  if (typeof e.cause !== "string" || !(REVOCATION_CAUSES as readonly string[]).includes(e.cause)) return false;
  return isLossCount(e.siteCount) && isLossCount(e.deviceCount) && isLossCount(e.grantCount);
}
function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === "string");
}
function isNonNegativeSafeInteger(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}
function isMember(v: unknown): v is Member {
  if (!isRecord(v)) return false;
  if (typeof v.id !== "string" || typeof v.label !== "string") return false;
  if (v.email !== undefined && v.email !== null && typeof v.email !== "string") return false;
  if (v.team !== undefined && v.team !== null && typeof v.team !== "string") return false;
  if (typeof v.role !== "string" || !(ROLES as readonly string[]).includes(v.role)) return false;
  if (!isStringArray(v.sites) || !isStringArray(v.devices) || !isStringArray(v.grants)) return false;
  if (v.until !== null && !(typeof v.until === "number" && Number.isFinite(v.until))) return false;
  if (!isNonNegativeSafeInteger(v.version)) return false;
  if (typeof v.pendingRevocation !== "boolean") return false;
  if (v.configuredSites !== undefined && v.configuredSites !== null && !isStringArray(v.configuredSites)) return false;
  const events = v.revocationEvents;
  if (events !== undefined && events !== null) {
    if (!Array.isArray(events) || events.length > MAX_REVOCATION_EVENTS || !events.every(isRevocationEvent)) return false;
  }
  return true;
}
function isSite(v: unknown): v is Site {
  return isRecord(v) && typeof v.id === "string" && typeof v.label === "string";
}
function isDevice(v: unknown): v is Device {
  if (!isRecord(v)) return false;
  return typeof v.id === "string" && typeof v.name === "string" && typeof v.site === "string" && isNonNegativeSafeInteger(v.generation);
}
function isAccessData(v: unknown): v is AccessData {
  if (!isRecord(v)) return false;
  if (!Array.isArray(v.members) || !Array.isArray(v.sites) || !Array.isArray(v.devices)) return false;
  if (v.auditProjectionPending !== undefined && typeof v.auditProjectionPending !== "boolean") return false;
  return v.members.every(isMember) && v.sites.every(isSite) && v.devices.every(isDevice);
}
function memberUntil(member: Member): number | null {
  return typeof member.until === "number" && Number.isFinite(member.until) ? member.until : null;
}
function isMemberExpired(member: Member, at: number) {
  const until = memberUntil(member);
  return member.role !== "disabled" && until !== null && until <= at;
}
function effectiveRoleFor(member: Member, at: number): Role {
  return isMemberExpired(member, at) ? "disabled" : member.role;
}
function upcomingExpiryDeadlines(data: AccessData | null, at: number): number[] {
  if (!data) return [];
  const deadlines = new Set<number>();
  for (const member of data.members) {
    if (member.role === "disabled") continue;
    const until = memberUntil(member);
    if (until !== null && until > at) deadlines.add(until);
  }
  return Array.from(deadlines).sort((a, b) => a - b);
}
function elapsedMemberKey(member: Member): string | null {
  const until = memberUntil(member);
  if (member.role === "disabled" || until === null) return null;
  return JSON.stringify([member.id, member.role, member.version, until]);
}
function rememberElapsedKey(handled: Set<string>, key: string): boolean {
  if (handled.has(key)) return false;
  handled.add(key);
  while (handled.size > MAX_EXPIRY_DEDUPE) {
    const oldest = handled.values().next().value;
    if (oldest === undefined) break;
    handled.delete(oldest);
  }
  return true;
}
function collectExpiryDeadlines(data: AccessData | null, at: number, handled: Set<string>): number[] {
  const deadlines = new Set<number>(upcomingExpiryDeadlines(data, at));
  if (!data) return Array.from(deadlines).sort((a, b) => a - b);
  for (const member of data.members) {
    if (member.role === "disabled") continue;
    const until = memberUntil(member);
    if (until === null || until > at) continue;
    const key = elapsedMemberKey(member);
    if (!key || !rememberElapsedKey(handled, key)) continue;
    deadlines.add(until);
  }
  return Array.from(deadlines).sort((a, b) => a - b);
}
function configuredSiteIds(member: Member, sites: Site[]) {
  return Array.isArray(member.configuredSites) ? member.configuredSites : sites.map((s) => s.id);
}
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function policyKeyFor(member: Member, sites: Site[]) {
  return JSON.stringify({
    role: member.role,
    sites: [...stringList(member.sites)].sort(),
    configuredSites: [...stringList(configuredSiteIds(member, sites))].sort(),
    devices: [...stringList(member.devices)].sort(),
    grants: [...stringList(member.grants)].sort(),
    until: typeof member.until === "number" && Number.isFinite(member.until) ? member.until : null,
  });
}
function draftKeyFor(draft: Draft) {
  return JSON.stringify({
    role: draft.role,
    sites: [...draft.sites].sort(),
    devices: Object.entries(draft.devices).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    until: draft.until,
    grants: [...draft.grants].sort(),
  });
}
function isDraftExpired(draft: Draft, at: number) {
  if (draft.role === "disabled") return false;
  const until = parseLocalInput(draft.until);
  return until !== null && until <= at;
}
function createDraftSnapshot(member: Member, data: AccessData, at: number = Date.now()) {
  const expired = isMemberExpired(member, at);
  const configured = new Set(configuredSiteIds(member, data.sites));
  const memberDevices = stringList(member.devices);
  const devices: Record<string, number> = {};
  if (!expired && member.role === "employee") {
    for (const device of data.devices) if (memberDevices.includes(device.id)) devices[device.id] = device.generation;
  }
  const deviceById = new Map(data.devices.map((device) => [device.id, device] as const));
  const boundDevices: Record<string, number> = {};
  for (const id of memberDevices) {
    const device = deviceById.get(id);
    if (device) boundDevices[id] = device.generation;
  }
  const draft: Draft = {
    role: expired ? "disabled" : member.role === "admin" ? "viewer" : member.role,
    sites: expired ? [] : stringList(member.sites).filter((id) => configured.has(id)),
    devices,
    until: expired || member.role === "admin" || member.role === "disabled" ? "" : toLocalInput(member.until),
    grants: expired ? [] : GRANT_KEYS.filter((grant) => stringList(member.grants).includes(grant)),
  };
  const baseline: DraftBaseline = {
    memberId: member.id,
    version: member.version,
    policyKey: policyKeyFor(member, data.sites),
    draftKey: draftKeyFor(draft),
    boundDevices,
  };
  return { draft, baseline };
}
function memberName(member: Member) { return member.label.trim() || member.email?.trim() || member.id; }
function pad2(n: number) { return String(n).padStart(2, "0"); }
function toLocalInput(ms: number | null) {
  if (ms == null) return "";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function parseLocalInput(value: string) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}
function RoleChip({ role, ko }: { role: Role; ko: boolean }) {
  return <span className={`ap-role ap-role-${role}`}>{roleLabel(role, ko)}</span>;
}
function Btn({ variant = "secondary", className = "", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "quiet" }) {
  return <button type="button" {...props} className={`ap-btn ap-btn-${variant}${className ? ` ${className}` : ""}`} />;
}
function Chips({ items, kind = "site", max = 2 }: { items: { id: string; label: string }[]; kind?: "site" | "device" | "grant"; max?: number }) {
  const shown = max > 0 ? items.slice(0, max) : items;
  const extra = max > 0 ? items.length - max : 0;
  return (
    <>
      {shown.map((x) => <span key={x.id} className={`ap-chip ap-chip-${kind}`}>{x.label}</span>)}
      {extra > 0 && <span className="ap-chip ap-chip-more" title={items.map((x) => x.label).join(", ")}>+{extra}</span>}
    </>
  );
}
function AuditPendingNotice({ ko }: { ko: boolean }) {
  return (
    <div className="ap-notice ap-notice-success ap-audit-pending" role="status">
      <span>
        <strong>{ko ? "콘솔 감사 동기화 대기 중" : "Console audit synchronization pending"}</strong>
        {" "}
        {ko
          ? "조직 전체의 콘솔 감사 동기화가 지연되었거나 확인에 실패했습니다. 이는 호스트 철회 대기와 별개이며, 개별 권한 변경의 적용 여부를 의미하지 않습니다."
          : "Organization-wide console audit synchronization is delayed or its check failed. This is separate from host withdrawal pending and does not indicate whether an individual access change was applied."}
      </span>
    </div>
  );
}

export function AccessPanel({ ko, onRefresh }: { ko: boolean; onRefresh: () => void }) {
  const api = useConsoleApi();
  const t = (koText: string, enText: string) => (ko ? koText : enText);
  const [data, setData] = useState<AccessData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ErrorInfo | null>(null);
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | Role>("all");
  const [pendingOnly, setPendingOnly] = useState(false);
  const [flash, setFlash] = useState<{ target: string } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [baseline, setBaseline] = useState<DraftBaseline | null>(null);
  const [frozenMember, setFrozenMember] = useState<Member | null>(null);
  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [formError, setFormError] = useState<string | null>(null);
  const [submitIssue, setSubmitIssue] = useState<{ kind: IssueKind; info?: ErrorInfo } | null>(null);
  const [saving, setSaving] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const [recheckWarning, setRecheckWarning] = useState<ErrorInfo | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [schedulerTick, setSchedulerTick] = useState(0);
  const loadSeq = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const readSeqRef = useRef(0);
  const readAbortRef = useRef<AbortController | null>(null);
  const readInFlightRef = useRef(false);
  const pendingDeadlinesRef = useRef<number[]>([]);
  const expiryTimerRef = useRef<number | null>(null);
  const expiryReadAbortRef = useRef<AbortController | null>(null);
  const expiryReadSeqRef = useRef(0);
  const expiryReadInFlightRef = useRef(false);
  const expiryHandledRef = useRef<Set<string>>(new Set());
  const draftRef = useRef<Draft | null>(null);
  const baselineRef = useRef<DraftBaseline | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const recheckWarningRef = useRef<ErrorInfo | null>(null);
  const savingRef = useRef(false);
  const selectionSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const drawerTitleId = useId();
  const drawerId = useId();
  const historyId = useId();
  const formId = useId();
  const applyRecheckWarning = useCallback((info: ErrorInfo | null) => {
    recheckWarningRef.current = info;
    setRecheckWarning(info);
  }, []);

  const load = useCallback(async () => {
    loadSeq.current += 1;
    const seq = loadSeq.current;
    loadAbortRef.current?.abort();
    expiryReadSeqRef.current += 1;
    expiryReadAbortRef.current?.abort();
    expiryReadAbortRef.current = null;
    expiryReadInFlightRef.current = false;
    expiryHandledRef.current.clear();
    readSeqRef.current += 1;
    readInFlightRef.current = false;
    readAbortRef.current?.abort();
    selectionSeqRef.current += 1;
    setRechecking(false); setReloadingLatest(false);
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true); setLoadError(null); setFlash(null);
    try {
      const res = await api<AccessData>("access.list", {}, controller.signal);
      if (controller.signal.aborted || seq !== loadSeq.current || !mountedRef.current) return;
      if (!isAccessData(res)) {
        setData(null); setLoadError({ status: 0, code: "invalid_response" });
        setSelectedId(null); setDraft(null); setBaseline(null); setFrozenMember(null);
        setStep("edit"); setFormError(null); setSubmitIssue(null); applyRecheckWarning(null);
        return;
      }
      applyRecheckWarning(null);
      setData(res);
    } catch (err) {
      if (controller.signal.aborted || seq !== loadSeq.current || !mountedRef.current) return;
      setData(null); setLoadError(errorInfo(err));
      setSelectedId(null); setDraft(null); setBaseline(null); setFrozenMember(null);
      setStep("edit"); setFormError(null); setSubmitIssue(null); applyRecheckWarning(null);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [api, applyRecheckWarning]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => {
      mountedRef.current = false;
      selectionSeqRef.current += 1;
      readSeqRef.current += 1;
      readInFlightRef.current = false;
      expiryReadSeqRef.current += 1;
      expiryReadInFlightRef.current = false;
      loadAbortRef.current?.abort();
      saveAbortRef.current?.abort();
      readAbortRef.current?.abort();
      expiryReadAbortRef.current?.abort();
      expiryReadAbortRef.current = null;
      if (expiryTimerRef.current !== null) {
        window.clearTimeout(expiryTimerRef.current);
        expiryTimerRef.current = null;
      }
    };
  }, [load]);

  const auditPending = data?.auditProjectionPending === true;
  const siteById = useMemo(() => new Map<string, Site>((data?.sites ?? []).map((s) => [s.id, s] as const)), [data]);
  const deviceById = useMemo(() => new Map<string, Device>((data?.devices ?? []).map((d) => [d.id, d] as const)), [data]);
  const dateFormatter = useMemo(
    () => new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    [ko],
  );
  const formatWhen = (ms: number | null) => {
    if (ms == null) return null;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : dateFormatter.format(date);
  };
  const siteLabel = (id: string) => siteById.get(id)?.label ?? id;
  const deviceLabel = (id: string) => deviceById.get(id)?.name ?? id;
  const now = Math.max(clockNow, Date.now());
  draftRef.current = draft;
  baselineRef.current = baseline;
  selectedIdRef.current = selectedId;
  const currentMember = useMemo(() => (data ? data.members.find((m) => m.id === selectedId) ?? null : null), [data, selectedId]);
  const selected = useMemo(() => currentMember ?? frozenMember, [currentMember, frozenMember]);
  const selectedDisplayRole: Role = selected ? effectiveRoleFor(selected, now) : "disabled";
  const selectedEmail = selected?.email?.trim() ?? "";
  const selectedTeam = selected?.team?.trim() ?? "";
  const drift = useMemo<DriftReason | null>(() => {
    if (!selectedId || !draft || !baseline || !data) return null;
    if (!currentMember) return "member-missing";
    if (currentMember.version !== baseline.version) return "version";
    if (policyKeyFor(currentMember, data.sites) !== baseline.policyKey) return "policy";
    for (const [id, generation] of Object.entries(baseline.boundDevices)) {
      const device = deviceById.get(id);
      if (!device || device.generation !== generation) return "device-generation";
    }
    for (const [id, generation] of Object.entries(draft.devices)) {
      const device = deviceById.get(id);
      if (!device || device.generation !== generation) return "device-generation";
    }
    return null;
  }, [selectedId, draft, baseline, data, currentMember, deviceById]);
  const revocationEvents = useMemo(
    () => (selected && Array.isArray(selected.revocationEvents) ? selected.revocationEvents.slice(0, MAX_REVOCATION_EVENTS) : []),
    [selected],
  );
  const siteChoices = useMemo<SiteChoice[]>(() => {
    if (!data || !selected) return [];
    const configured = configuredSiteIds(selected, data.sites);
    const set = new Set(configured);
    const known = data.sites.filter((s) => set.has(s.id)).map((s) => ({ id: s.id, label: s.label, known: true }));
    const knownIds = new Set(known.map((s) => s.id));
    const extra = configured.filter((id) => !knownIds.has(id)).map((id) => ({ id, label: id, known: false }));
    return [...known, ...extra];
  }, [data, selected]);
  const filteredMembers = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    const at = Math.max(clockNow, Date.now());
    return data.members.filter((m) => {
      const expired = isMemberExpired(m, at);
      const role = expired ? "disabled" : m.role;
      const sites = expired ? [] : m.sites;
      const devices = expired ? [] : m.devices;
      const grants = expired ? [] : m.grants;
      if (roleFilter !== "all" && role !== roleFilter) return false;
      if (pendingOnly && !m.pendingRevocation) return false;
      if (!q) return true;
      const haystack = [
        m.label, m.email ?? "", m.team ?? "", m.id, role, roleLabel(role, ko),
        ...sites, ...sites.map((id) => siteById.get(id)?.label ?? ""),
        ...devices, ...devices.map((id) => deviceById.get(id)?.name ?? ""),
        ...grants, ...grants.map((g) => grantLabel(g, ko)),
      ].join("\n").toLowerCase();
      return haystack.includes(q);
    });
  }, [data, query, roleFilter, pendingOnly, ko, siteById, deviceById, clockNow]);
  const deviceChoices = useMemo(() => {
    if (!data || !draft || draft.role !== "employee") return [];
    const inSites = data.devices.filter((d) => draft.sites.includes(d.site));
    const extra = data.devices.filter((d) => draft.devices[d.id] !== undefined && !draft.sites.includes(d.site));
    return [...inSites, ...extra];
  }, [data, draft]);
  const unlistedAssigned = useMemo(() => {
    if (!data || !selected || selected.role !== "employee") return [];
    return selected.devices.filter((id) => !deviceById.has(id));
  }, [data, selected, deviceById]);

  const hasFilters = query.trim() !== "" || roleFilter !== "all" || pendingOnly;
  const unavailable = loadError ? isUnavailableInfo(loadError) : false;
  const authProblem = loadError ? isAuthInfo(loadError) : false;
  const parsedDraftUntil = draft ? parseLocalInput(draft.until) : null;
  const invalidDraftUntil = !!draft?.until && parsedDraftUntil === null;
  const pastDraftUntil = parsedDraftUntil !== null && parsedDraftUntil <= now;
  const previewUntil = draft && draft.role !== "disabled" ? parseLocalInput(draft.until) : null;
  const previewSites = draft && draft.role !== "disabled" ? siteChoices.filter((s) => draft.sites.includes(s.id)) : [];
  const previewDevices = useMemo(() => {
    if (!draft || draft.role !== "employee") return [];
    const known = new Map<string, Device>((data?.devices ?? []).map((device) => [device.id, device] as const));
    return Object.entries(draft.devices).map(([id, generation]) => {
      const device = known.get(id);
      return { id, name: device?.name ?? id, site: device?.site ?? "", generation, missing: !device };
    });
  }, [data, draft]);
  const previewGrants = draft && draft.role === "delegate" ? GRANT_KEYS.filter((g) => draft.grants.includes(g)) : [];
  const issueCopy = submitIssue ? ISSUE_COPY[submitIssue.kind][ko ? "ko" : "en"] : null;
  const driftCopy = drift ? DRIFT_COPY[drift][ko ? "ko" : "en"] : null;
  const readBusy = rechecking || reloadingLatest;
  const saveBlocked = saving || readBusy || !!drift || !!recheckWarning;
  const drawerOpen = selected !== null && draft !== null;

  function restoreFocus() {
    const el = returnFocusRef.current;
    const apply = () => { if (el?.isConnected) el.focus(); else searchRef.current?.focus(); };
    apply();
    window.setTimeout(apply, 0);
  }
  function closeDrawer() {
    if (saving || savingRef.current) return;
    saveAbortRef.current?.abort();
    readAbortRef.current?.abort();
    readSeqRef.current += 1;
    readInFlightRef.current = false;
    selectionSeqRef.current += 1;
    setRechecking(false); setReloadingLatest(false); applyRecheckWarning(null);
    setSelectedId(null); setDraft(null); setBaseline(null); setFrozenMember(null);
    setStep("edit"); setFormError(null); setSubmitIssue(null);
    restoreFocus();
  }
  function handleAuthLoss(info: ErrorInfo) {
    selectionSeqRef.current += 1;
    readSeqRef.current += 1;
    readInFlightRef.current = false;
    loadSeq.current += 1;
    expiryReadSeqRef.current += 1;
    expiryReadInFlightRef.current = false;
    expiryHandledRef.current.clear();
    pendingDeadlinesRef.current = [];
    readAbortRef.current?.abort();
    saveAbortRef.current?.abort();
    loadAbortRef.current?.abort();
    expiryReadAbortRef.current?.abort();
    expiryReadAbortRef.current = null;
    if (expiryTimerRef.current !== null) {
      window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
    saveAbortRef.current = null;
    savingRef.current = false;
    if (!mountedRef.current) return;
    setData(null);
    setSelectedId(null); setDraft(null); setBaseline(null); setFrozenMember(null);
    setStep("edit"); setFormError(null); setSubmitIssue(null);
    applyRecheckWarning(null); setRechecking(false); setReloadingLatest(false); setSaving(false);
    setFlash(null); setLoading(false); setLoadError(info);
    onRefresh();
  }
  function refreshAll() {
    if (loading || saving || savingRef.current || readBusy || readInFlightRef.current) return;
    onRefresh();
    void load();
  }
  function clearFilters() { setQuery(""); setRoleFilter("all"); setPendingOnly(false); }
  function openMember(member: Member, trigger: HTMLElement | null) {
    if (loading || saving || savingRef.current || readBusy || readInFlightRef.current || !data) return;
    const snapshot = createDraftSnapshot(member, data);
    readAbortRef.current?.abort();
    readSeqRef.current += 1;
    readInFlightRef.current = false;
    selectionSeqRef.current += 1;
    setRechecking(false); setReloadingLatest(false); applyRecheckWarning(null);
    returnFocusRef.current = trigger;
    setSelectedId(member.id);
    setDraft(snapshot.draft);
    setBaseline(snapshot.baseline);
    setFrozenMember(member);
    setStep("edit"); setFormError(null); setSubmitIssue(null);
  }
  function updateDraft(patch: Partial<Draft>) { setDraft((d) => (d ? { ...d, ...patch } : d)); setFormError(null); }
  function changeRole(role: EditRole) {
    setDraft((d) => d ? {
      ...d, role,
      grants: role === "delegate" ? d.grants : [],
      devices: role === "employee" ? d.devices : {},
      until: role === "disabled" ? "" : d.until,
    } : d);
    setFormError(null);
  }
  function toggleSite(id: string, checked: boolean) {
    setDraft((d) => {
      if (!d) return d;
      const sites = checked ? Array.from(new Set([...d.sites, id])) : d.sites.filter((s) => s !== id);
      const devices = { ...d.devices };
      if (!checked) for (const device of data?.devices ?? []) if (device.site === id) delete devices[device.id];
      return { ...d, sites, devices };
    });
    setFormError(null);
  }
  function toggleDevice(id: string, generation: number, checked: boolean) {
    setDraft((d) => {
      if (!d) return d;
      const devices = { ...d.devices };
      if (checked) devices[id] = generation; else delete devices[id];
      return { ...d, devices };
    });
    setFormError(null);
  }
  function toggleGrant(grant: string, checked: boolean) {
    setDraft((d) => d ? {
      ...d,
      grants: checked ? Array.from(new Set([...d.grants, grant])) : d.grants.filter((g) => g !== grant),
    } : d);
    setFormError(null);
  }
  function untilError(role: EditRole, value: string) {
    if (role === "disabled") return null;
    const required = role === "delegate";
    if (!value) {
      return required ? t("위임 접근에는 만료 시각이 필수입니다.", "Delegate access requires an expiration date and time.") : null;
    }
    const parsed = parseLocalInput(value);
    if (parsed === null) return t("올바른 만료 날짜와 시간을 입력하세요.", "Enter a valid expiration date and time.");
    if (parsed <= Date.now()) {
      return required
        ? t("위임 만료 시각은 현재보다 미래여야 합니다.", "Delegate expiration must be in the future.")
        : t("만료 시각은 현재보다 미래여야 합니다. 즉시 철회하려면 역할을 비활성으로 변경하세요.", "Expiration must be in the future. To revoke access immediately, set the role to disabled.");
    }
    return null;
  }
  function handleReview(e?: FormEvent) {
    e?.preventDefault();
    if (!draft || !selected || !data || !baseline || loading || saving || savingRef.current || readBusy || readInFlightRef.current || drift || recheckWarning || recheckWarningRef.current) return;
    setFormError(null);
    const error = untilError(draft.role, draft.until);
    if (error) { setFormError(error); return; }
    if (draft.role === "employee") {
      const outOfScope = data.devices.filter((d) => draft.devices[d.id] !== undefined && !draft.sites.includes(d.site));
      if (outOfScope.length) {
        const names = outOfScope.map((d) => d.name).join(", ");
        setFormError(t(`선택한 사이트에 속하지 않는 기기: ${names}. 사이트를 선택하거나 기기를 해제하세요.`, `Devices outside the selected sites: ${names}. Select their site or clear them.`));
        return;
      }
    }
    setSubmitIssue(null); setStep("confirm");
  }
  function buildPayload(current: Draft): SetPayload | null {
    if (!baseline) return null;
    const until = current.role === "disabled" ? null : current.until ? parseLocalInput(current.until) : null;
    const sites = current.role === "disabled" ? [] : siteChoices.filter((s) => current.sites.includes(s.id)).map((s) => s.id);
    const devices = current.role === "employee"
      ? Object.entries(current.devices).map(([id, generation]) => ({ id, generation }))
      : [];
    const grants = current.role === "delegate" ? GRANT_KEYS.filter((g) => current.grants.includes(g)) : [];
    return { id: baseline.memberId, version: baseline.version, role: current.role, sites, devices, until, grants };
  }
  async function submit() {
    if (!selected || !draft || !data || !baseline || loading || saving || savingRef.current || readBusy || readInFlightRef.current || drift || recheckWarning || recheckWarningRef.current) return;
    const payload = buildPayload(draft);
    if (!payload) return;
    const error = untilError(payload.role, draft.until);
    if (error) {
      setStep("edit"); setFormError(error);
      return;
    }
    expiryReadSeqRef.current += 1;
    expiryReadInFlightRef.current = false;
    expiryReadAbortRef.current?.abort();
    expiryReadAbortRef.current = null;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    savingRef.current = true;
    setSaving(true); setSubmitIssue(null);
    try {
      const res = await api<AccessData>("access.set", { ...payload }, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      if (!isAccessData(res)) { setSubmitIssue({ kind: "invalid" }); return; }
      const target = memberName(selected);
      readAbortRef.current?.abort();
      readSeqRef.current += 1;
      readInFlightRef.current = false;
      selectionSeqRef.current += 1;
      setRechecking(false); setReloadingLatest(false); applyRecheckWarning(null);
      setData(res); setSelectedId(null); setDraft(null); setBaseline(null); setFrozenMember(null);
      setStep("edit"); setFormError(null); setSubmitIssue(null);
      setFlash({ target });
      restoreFocus();
      onRefresh();
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return;
      const info = errorInfo(err);
      if (isAuthInfo(info)) { handleAuthLoss(info); return; }
      const kind: IssueKind = isConflictInfo(info) ? "conflict" : "error";
      setSubmitIssue({ kind, info });
    } finally {
      if (saveAbortRef.current === controller) { saveAbortRef.current = null; savingRef.current = false; setSaving(false); }
    }
  }
  async function recheck() {
    if (!draft || !baseline || !selectedId || loading || saving || savingRef.current || readBusy || readInFlightRef.current) return;
    expiryReadSeqRef.current += 1;
    expiryReadInFlightRef.current = false;
    expiryReadAbortRef.current?.abort();
    expiryReadAbortRef.current = null;
    const selectionToken = selectionSeqRef.current;
    readSeqRef.current += 1;
    const seq = readSeqRef.current;
    readInFlightRef.current = true;
    readAbortRef.current?.abort();
    const controller = new AbortController();
    readAbortRef.current = controller;
    setRechecking(true);
    try {
      const res = await api<AccessData>("access.list", {}, controller.signal);
      if (controller.signal.aborted || seq !== readSeqRef.current || selectionToken !== selectionSeqRef.current || !mountedRef.current) return;
      if (!isAccessData(res)) { applyRecheckWarning({ status: 0, code: "invalid_response" }); return; }
      applyRecheckWarning(null);
      setData(res);
    } catch (err) {
      if (controller.signal.aborted || seq !== readSeqRef.current || selectionToken !== selectionSeqRef.current || !mountedRef.current) return;
      const info = errorInfo(err);
      if (isAuthInfo(info) || isStaleAuthorityConflict(info)) { handleAuthLoss(info); return; }
      applyRecheckWarning(info);
    } finally {
      if (seq === readSeqRef.current) {
        readAbortRef.current = null;
        readInFlightRef.current = false;
        if (mountedRef.current) setRechecking(false);
      }
    }
  }
  async function reloadLatest() {
    if (saving || savingRef.current || readBusy || readInFlightRef.current || loading || !baseline || !selectedId) return;
    expiryReadSeqRef.current += 1;
    expiryReadInFlightRef.current = false;
    expiryReadAbortRef.current?.abort();
    expiryReadAbortRef.current = null;
    const targetId = baseline.memberId;
    const selectionToken = selectionSeqRef.current;
    readSeqRef.current += 1;
    const seq = readSeqRef.current;
    readInFlightRef.current = true;
    readAbortRef.current?.abort();
    const controller = new AbortController();
    readAbortRef.current = controller;
    setReloadingLatest(true);
    try {
      const res = await api<AccessData>("access.list", {}, controller.signal);
      if (controller.signal.aborted || seq !== readSeqRef.current || selectionToken !== selectionSeqRef.current || !mountedRef.current) return;
      if (!isAccessData(res)) { applyRecheckWarning({ status: 0, code: "invalid_response" }); return; }
      setData(res);
      const latestMember = res.members.find((m) => m.id === targetId) ?? null;
      if (!latestMember) {
        setSelectedId(null); setDraft(null); setBaseline(null); setFrozenMember(null);
        setStep("edit"); setFormError(null); setSubmitIssue(null); applyRecheckWarning(null);
        restoreFocus();
        return;
      }
      const snapshot = createDraftSnapshot(latestMember, res);
      setSelectedId(latestMember.id);
      setDraft(snapshot.draft);
      setBaseline(snapshot.baseline);
      setFrozenMember(latestMember);
      setStep("edit"); setFormError(null); setSubmitIssue(null); applyRecheckWarning(null);
    } catch (err) {
      if (controller.signal.aborted || seq !== readSeqRef.current || selectionToken !== selectionSeqRef.current || !mountedRef.current) return;
      const info = errorInfo(err);
      if (isAuthInfo(info) || isStaleAuthorityConflict(info)) { handleAuthLoss(info); return; }
      applyRecheckWarning(info);
    } finally {
      if (seq === readSeqRef.current) {
        readAbortRef.current = null;
        readInFlightRef.current = false;
        if (mountedRef.current) setReloadingLatest(false);
      }
    }
  }
  async function runExpiryRefresh() {
    if (!mountedRef.current) return;
    const at = Date.now();
    const due = pendingDeadlinesRef.current.filter((deadline) => deadline <= at);
    if (due.length === 0) return;
    if (loading || saving || savingRef.current || rechecking || reloadingLatest || readInFlightRef.current || expiryReadInFlightRef.current) return;
    pendingDeadlinesRef.current = pendingDeadlinesRef.current.filter((deadline) => deadline > at);
    if (data) {
      for (const member of data.members) {
        if (member.role === "disabled") continue;
        const until = memberUntil(member);
        if (until === null || until > at) continue;
        const key = elapsedMemberKey(member);
        if (key) rememberElapsedKey(expiryHandledRef.current, key);
      }
    }
    expiryReadSeqRef.current += 1;
    const seq = expiryReadSeqRef.current;
    expiryReadAbortRef.current?.abort();
    const controller = new AbortController();
    expiryReadAbortRef.current = controller;
    expiryReadInFlightRef.current = true;
    const loadToken = loadSeq.current;
    try {
      const res = await api<AccessData>("access.list", {}, controller.signal);
      if (controller.signal.aborted || seq !== expiryReadSeqRef.current || !mountedRef.current) return;
      if (loadToken !== loadSeq.current || savingRef.current || !isAccessData(res)) return;
      applyRecheckWarning(null);
      const targetId = selectedIdRef.current;
      const currentDraft = draftRef.current;
      const currentBaseline = baselineRef.current;
      if (targetId && currentDraft && currentBaseline && currentBaseline.memberId === targetId && draftKeyFor(currentDraft) === currentBaseline.draftKey) {
        const latest = res.members.find((m) => m.id === targetId) ?? null;
        const atResolve = Date.now();
        if (latest && (isMemberExpired(latest, atResolve) || isDraftExpired(currentDraft, atResolve))) {
          const snapshot = createDraftSnapshot(latest, res, atResolve);
          setDraft(snapshot.draft);
          setBaseline(snapshot.baseline);
          setFrozenMember(latest);
        }
      }
      setData(res);
    } catch (err) {
      if (controller.signal.aborted || seq !== expiryReadSeqRef.current || !mountedRef.current) return;
      if (loadToken !== loadSeq.current || savingRef.current) return;
      const info = errorInfo(err);
      if (isAuthInfo(info) || isStaleAuthorityConflict(info)) { handleAuthLoss(info); return; }
    } finally {
      if (expiryReadSeqRef.current === seq) {
        expiryReadAbortRef.current = null;
        expiryReadInFlightRef.current = false;
        if (mountedRef.current) setSchedulerTick((n) => n + 1);
      }
    }
  }
  function backToEdit() { if (!saving && !savingRef.current) { setStep("edit"); setSubmitIssue(null); setFormError(null); } }
  function backoutIssue() {
    if (saving || savingRef.current || readBusy || readInFlightRef.current) return;
    if (submitIssue?.kind === "auth") { handleAuthLoss(submitIssue.info ?? { status: 0, code: "" }); return; }
    closeDrawer();
  }
  function handleDrawerKey(e: ReactKeyboardEvent<HTMLElement>) {
    if (e.key === "Escape") { e.stopPropagation(); if (!saving && !savingRef.current) closeDrawer(); return; }
    if (e.key !== "Tab") return;
    const root = drawerRef.current;
    if (!root) return;
    const nodes = Array.from(root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    )).filter((el) => !el.hasAttribute("hidden"));
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (!first || !last) { e.preventDefault(); root.focus(); return; }
    const active = document.activeElement as HTMLElement | null;
    const index = active ? nodes.indexOf(active) : -1;
    if (index === -1) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
    else if (e.shiftKey && index === 0) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && index === nodes.length - 1) { e.preventDefault(); first.focus(); }
  }

  useEffect(() => {
    if (!selectedId) return;
    const root = drawerRef.current;
    if (!root) return;
    const target = step === "edit" && !submitIssue ? root.querySelector<HTMLElement>(".ap-drawer-close") : root;
    target?.focus();
  }, [selectedId, step, submitIssue]);
  useEffect(() => {
    if (selectedId && saving) drawerRef.current?.focus();
  }, [selectedId, saving]);
  useEffect(() => {
    if (!selectedId) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = previous; };
  }, [selectedId]);

  useEffect(() => {
    const stamp = Date.now();
    pendingDeadlinesRef.current = collectExpiryDeadlines(data, stamp, expiryHandledRef.current);
    setClockNow(stamp);
    setSchedulerTick((n) => n + 1);
  }, [data]);

  useEffect(() => {
    if (expiryTimerRef.current !== null) {
      window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
    const current = Date.now();
    let next: number | null = null;
    for (const deadline of pendingDeadlinesRef.current) {
      if (deadline > current && (next === null || deadline < next)) next = deadline;
    }
    if (next === null) return;
    const delay = Math.min(next - current, MAX_EXPIRY_TIMER_MS);
    const timer = window.setTimeout(() => {
      if (expiryTimerRef.current === timer) expiryTimerRef.current = null;
      setClockNow(Date.now());
      setSchedulerTick((n) => n + 1);
    }, delay);
    expiryTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (expiryTimerRef.current === timer) expiryTimerRef.current = null;
    };
  }, [data, schedulerTick]);

  useEffect(() => {
    void runExpiryRefresh();
  }, [data, schedulerTick, clockNow, loading, saving, rechecking, reloadingLatest]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      setClockNow(Date.now());
      setSchedulerTick((n) => n + 1);
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  const activeSiteItems = (ids: string[]) => ids.map((id) => ({ id, label: siteLabel(id) }));
  const activeDeviceItems = (ids: string[]) => ids.map((id) => ({ id, label: deviceLabel(id) }));
  const activeGrantItems = (ids: string[]) => ids.map((id) => ({ id, label: grantLabel(id, ko) }));

  return (
    <section className="access-panel" aria-labelledby={titleId} aria-busy={loading || undefined}>
      <div className="ap-page" aria-hidden={selected && draft ? true : undefined}>
        <header className="ap-head">
          <div className="ap-heading">
            <div className="ap-title-row">
              <h1 id={titleId}>{t("조직 및 접근 권한", "Organization access")}</h1>
              {data && (
                <>
                  <span className="ap-sr">{t(`총 ${data.members.length}명`, `${data.members.length} total members`)}</span>
                  <span className="ap-total" aria-hidden="true">
                    {t(`총 ${data.members.length}명`, `${data.members.length} total`)}
                  </span>
                </>
              )}
            </div>
            <p className="ap-sub">{t("구성원의 역할과 접근 범위를 관리합니다. 초대와 계정 생성은 조직의 인증 서비스에서 처리합니다.", "Manage member roles and access scope. Your organization's identity service handles invitations and account creation.")}</p>
          </div>
          <Btn variant="quiet" className="ap-refresh" onClick={refreshAll} disabled={loading || saving} aria-label={t("접근 권한 새로 고침", "Refresh access")}>
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.34 5.66M20 4v7h-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <span>{loading ? t("불러오는 중", "Refreshing") : t("새로 고침", "Refresh")}</span>
          </Btn>
        </header>

        {flash && (
          <div className="ap-notice ap-notice-success" role="status">
            <span>{t(`${flash.target}의 접근 권한을 저장했습니다.`, `Access saved for ${flash.target}.`)}</span>
            <button type="button" onClick={() => setFlash(null)} aria-label={t("알림 닫기", "Dismiss notice")}>×</button>
          </div>
        )}
        {auditPending && <AuditPendingNotice ko={ko} />}

        {!data ? (
          loading ? (
            <div className="ap-state" role="status" aria-live="polite">
              <div className="ap-spinner" aria-hidden="true" />
              <h2>{t("접근 권한을 불러오는 중", "Loading access")}</h2>
              <p>{t("서버의 실제 구성원과 범위를 확인하고 있습니다.", "Fetching the server's actual members and scopes.")}</p>
            </div>
          ) : (
            <div className="ap-state ap-state-error" role="alert">
              <h2>{unavailable ? t("접근 권한 관리를 사용할 수 없습니다", "Access management is not available") : authProblem ? t("관리자 권한이 필요합니다", "Administrator access required") : t("접근 권한을 불러오지 못했습니다", "Could not load access")}</h2>
              <p>{unavailable ? t("이 서버에 접근 권한 API가 없습니다. 다른 관리 기능은 계속 사용할 수 있습니다.", "This server does not expose the access endpoints. Other management areas continue to work.") : authProblem ? t("세션이 변경되었을 수 있습니다. 다시 불러와 관리자 권한을 확인하세요.", "Your session may have changed. Reload to check your administrator access.") : t("서버 응답을 받지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.", "No response from the server. Check your connection and try again.")}</p>
              {loadError && (loadError.code || loadError.status > 0) && (
                <code className="ap-code">{loadError.code}{loadError.code && loadError.status > 0 ? " · " : ""}{loadError.status > 0 ? `HTTP ${loadError.status}` : ""}</code>
              )}
              <Btn variant="primary" onClick={() => void load()} disabled={loading}>{authProblem ? t("다시 불러오기", "Reload") : t("다시 시도", "Retry")}</Btn>
            </div>
          )
        ) : (
          <>
            <div className="ap-toolbar">
              <label className="ap-search">
                <span className="ap-sr">{t("구성원 검색: 이름, 이메일, 부서, 사이트, 기기", "Search members: name, email, team, site, or device")}</span>
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" /><path d="m20 20-3.5-3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
                <input ref={searchRef} type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("구성원 검색", "Search members")} title={t("이름, 이메일, 부서, 사이트, 기기로 검색", "Search by name, email, team, site, or device")} autoComplete="off" spellCheck={false} />
              </label>
              <label className="ap-filter">
                <span className="ap-sr">{t("역할 필터", "Role filter")}</span>
                <select className="ap-select" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value as "all" | Role)}>
                  <option value="all">{t("모든 역할", "All roles")}</option>
                  {ROLES.map((role) => <option key={role} value={role}>{roleLabel(role, ko)}</option>)}
                </select>
              </label>
              <label className="ap-check ap-pending-filter">
                <input type="checkbox" checked={pendingOnly} onChange={(e) => setPendingOnly(e.target.checked)} />
                <span>{t("호스트 철회 대기만", "Host withdrawal pending")}</span>
              </label>
            </div>
            <div className="ap-list-meta" aria-live="polite">
              <span>{hasFilters ? t(`${filteredMembers.length}명 표시 / 전체 ${data.members.length}명`, `Showing ${filteredMembers.length} of ${data.members.length}`) : t(`전체 ${data.members.length}명`, `${data.members.length} members`)}</span>
              {hasFilters && <button type="button" className="ap-link-btn" onClick={clearFilters}>{t("필터 초기화", "Clear filters")}</button>}
            </div>

            {data.members.length === 0 ? (
              <div className="ap-state ap-state-empty">
                <h2>{t("설정된 구성원이 없습니다", "No configured members yet")}</h2>
                <p>{t("이 패널은 기존에 설정된 구성원만 변경합니다. 초대와 계정 생성은 IdP(identity provider)에서 관리합니다.", "This panel only changes existing configured members. Invitations and account creation are managed by your identity provider (IdP).")}</p>
              </div>
            ) : filteredMembers.length === 0 ? (
              <div className="ap-state ap-state-empty">
                <h2>{t("일치하는 구성원이 없습니다", "No members match")}</h2>
                <p>{t("검색어나 필터를 조정하세요.", "Adjust the search or filters.")}</p>
                <Btn onClick={clearFilters}>{t("필터 초기화", "Clear filters")}</Btn>
              </div>
            ) : (
              <div className="ap-table-wrap">
                <table className="ap-table">
                  <caption className="ap-sr">{t("실제 접근 권한이 있는 구성원 목록", "Members with actual access settings")}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{t("이름", "Name")}</th><th scope="col">{t("부서", "Department")}</th><th scope="col">{t("역할", "Role")}</th>
                      <th scope="col">{t("접근", "Access")}</th><th scope="col">{t("만료", "Expiry")}</th><th scope="col">{t("관리", "Controls")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMembers.map((member) => {
                      const name = memberName(member);
                      const email = member.email?.trim() ?? "";
                      const team = member.team?.trim() ?? "";
                      const until = memberUntil(member);
                      const untilText = formatWhen(until);
                      const expired = until !== null && until <= now;
                      const effectiveRole = effectiveRoleFor(member, now);
                      const isAdmin = effectiveRole === "admin";
                      const noAccess = effectiveRole === "disabled" || (member.sites.length === 0 && member.devices.length === 0 && (effectiveRole !== "delegate" || member.grants.length === 0));
                      return (
                        <tr key={member.id} className="ap-row" onClick={(e) => {
                          if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) return;
                          openMember(member, e.currentTarget.querySelector("button"));
                        }}>
                          <td className="ap-col-member">
                            <div className="ap-member">
                              <span className="ap-name">{name}</span>
                              {email && <span className="ap-email">{email}</span>}
                            </div>
                          </td>
                          <td className={`ap-col-team${team ? "" : " ap-empty"}`} data-label={t("부서", "Department")}>
                            {team ? <span className="ap-team">{team}</span> : <span className="ap-muted">{t("미지정", "Not set")}</span>}
                          </td>
                          <td className="ap-col-role" data-label={t("역할", "Role")}><RoleChip role={effectiveRole} ko={ko} /></td>
                          <td className="ap-col-access" data-label={t("접근", "Access")}>
                            <div className="ap-access-list">
                              {isAdmin ? <span className="ap-muted">{t("제한 없는 관리자", "Unrestricted admin")}</span>
                                : effectiveRole === "disabled" || noAccess ? <span className="ap-muted">{t("접근 없음", "No access")}</span>
                                : <>
                                    <Chips kind="site" items={activeSiteItems(member.sites)} />
                                    <Chips kind="device" items={activeDeviceItems(member.devices)} />
                                    {effectiveRole === "delegate" && <Chips kind="grant" items={activeGrantItems(member.grants)} />}
                                  </>}
                            </div>
                            {member.pendingRevocation && (
                              <span className="ap-pill ap-pill-pending" title={t("레지스트리 권한은 이미 제거되었으며 호스트 확인만 대기 중입니다.", "Registry authority is already removed; only the host receipt is pending.")}>
                                {t("호스트 철회 대기", "Host withdrawal pending")}
                              </span>
                            )}
                          </td>
                          <td className="ap-col-exp" data-label={t("만료", "Expiration")}>
                            {member.until == null ? <span className="ap-muted">{member.role === "disabled" ? "—" : t("만료 없음", "No expiry")}</span>
                              : untilText === null ? <span className="ap-muted">{t("알 수 없음", "Unknown")}</span>
                              : <span className={expired ? "ap-exp ap-exp-past" : "ap-exp"}>{untilText}{expired && <span className="ap-pill ap-pill-expired">{t("만료됨", "Expired")}</span>}</span>}
                          </td>
                          <td className="ap-col-edit">
                            <button
                              type="button" className="ap-edit-btn" onClick={(e) => { e.stopPropagation(); openMember(member, e.currentTarget); }}
                              disabled={loading || saving} aria-haspopup="dialog" aria-expanded={drawerOpen && selectedId === member.id} aria-controls={drawerOpen && selectedId === member.id ? drawerId : undefined}
                              aria-label={isAdmin ? t(`${name} 접근 권한 보기 (관리자, 읽기 전용)`, `View access for ${name} (administrator, read-only)`) : t(`${name} 접근 권한 편집`, `Edit access for ${name}`)}
                            >
                              {isAdmin ? t("보기", "View") : t("편집", "Edit")}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      {selected && draft && (
        <div className="ap-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !saving) closeDrawer(); }}>
          <aside ref={drawerRef} id={drawerId} className="ap-drawer" role="dialog" aria-modal="true" aria-labelledby={drawerTitleId} aria-busy={saving || readBusy || undefined} tabIndex={-1} onKeyDown={handleDrawerKey}>
            <header className="ap-drawer-head">
              <div className="ap-drawer-head-text">
                <p className="ap-drawer-kicker">{submitIssue ? t("동기화 필요", "Needs reload") : step === "confirm" ? t("변경 확인", "Review change") : selectedDisplayRole === "admin" ? t("관리자 (읽기 전용)", "Administrator (read-only)") : t("구성원 접근 권한", "Member access")}</p>
                <h2 id={drawerTitleId}>{memberName(selected)}</h2>
                {(selectedEmail || selectedTeam) && (
                  <span className="ap-drawer-contact">
                    {selectedEmail && <span>{selectedEmail}</span>}
                    {selectedTeam && <span>{selectedTeam}</span>}
                  </span>
                )}
              </div>
              <button type="button" className="ap-drawer-close" onClick={closeDrawer} disabled={saving} aria-label={t("닫기", "Close")}>×</button>
            </header>

            <div className="ap-drawer-body">
              {auditPending && <AuditPendingNotice ko={ko} />}
              {selected.pendingRevocation && !drift && (
                <div className="ap-recheck">
                  <p className="ap-recheck-text">
                    <strong>{t("호스트 철회 대기 중", "Host withdrawal pending")}</strong>
                    {t("호스트 확인을 기다리는 중입니다. 상태 다시 확인은 서버의 최신 접근 목록만 다시 불러오며 저장이나 확인 작업을 수행하지 않습니다. 초안과 편집 내용은 유지됩니다.", "Waiting for the host receipt. Rechecking only reloads the latest access list from the server; it performs no save or confirmation and keeps your draft.")}
                  </p>
                  <Btn variant="secondary" className="ap-btn-small ap-recheck-btn" onClick={() => void recheck()} disabled={loading || saving || readBusy}>
                    {rechecking ? t("확인 중…", "Checking…") : t("상태 다시 확인", "Recheck status")}
                  </Btn>
                </div>
              )}
              {recheckWarning && (
                <div className="ap-recheck-warning" role="alert">
                  <strong>
                    {recheckWarning.code === "invalid_response"
                      ? t("상태를 확인하지 못했습니다", "Could not verify status")
                      : t("상태가 오래되었을 수 있습니다", "Status may be stale")}
                  </strong>
                  <p>
                    {recheckWarning.code === "invalid_response"
                      ? t("서버가 예상한 접근 목록 형식을 반환하지 않아 최신 상태를 확인하지 못했습니다. 초안은 유지되었으며, 이전 저장이 적용되었는지 여부는 아직 알 수 없습니다. 저장하기 전에 최신 접근 목록을 다시 불러와 확인하세요. 저장 요청은 자동으로 다시 보내지 않습니다.", "The server did not return the expected access list, so the latest state could not be verified. Your draft was kept, and whether any prior save was applied remains unknown. Reload the latest access list again before saving. The console does not resend the save automatically.")
                      : t("서버 상태를 확인하지 못해 최신 상태를 알 수 없습니다. 초안은 유지되었으며, 이전 저장이 적용되었는지 여부는 아직 알 수 없습니다. 저장하기 전에 최신 접근 목록을 다시 불러와 확인하세요. 저장 요청은 자동으로 다시 보내지 않습니다.", "Could not check the server status, so the latest state is unknown. Your draft was kept, and whether any prior save was applied remains unknown. Reload the latest access list again before saving. The console does not resend the save automatically.")}
                  </p>
                  {(recheckWarning.code || recheckWarning.status > 0) && (
                    <code className="ap-code">{recheckWarning.code}{recheckWarning.code && recheckWarning.status > 0 ? " · " : ""}{recheckWarning.status > 0 ? `HTTP ${recheckWarning.status}` : ""}</code>
                  )}
                </div>
              )}
              {driftCopy && (
                <div className="ap-drift" role="alert">
                  <div>
                    <span className="ap-drift-title">{driftCopy[0]}</span>
                    <p>{driftCopy[1]}</p>
                  </div>
                </div>
              )}
              {issueCopy ? (
                <div className="ap-issue" role="alert">
                  <h3>{issueCopy[0]}</h3>
                  <p>{issueCopy[1]}</p>
                  {submitIssue?.info && (submitIssue.info.code || submitIssue.info.status > 0) && (
                    <code className="ap-code">{submitIssue.info.code}{submitIssue.info.code && submitIssue.info.status > 0 ? " · " : ""}{submitIssue.info.status > 0 ? `HTTP ${submitIssue.info.status}` : ""}</code>
                  )}
                </div>
              ) : step === "confirm" ? (
                <div className="ap-confirm">
                  <p className="ap-hint">{t("저장하기 전에 실제 변경 내용과 적용 방식을 확인하세요.", "Review the exact change and how it will be enforced before saving.")}</p>
                  <dl className="ap-review">
                    <div>
                      <dt>{t("대상", "Target")}</dt>
                      <dd>
                        <strong>{memberName(selected)}</strong>
                        {(selectedEmail || selectedTeam) && (
                          <span className="ap-muted">{[selectedEmail, selectedTeam].filter(Boolean).join(" · ")}</span>
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("역할", "Role")}</dt>
                      <dd>{selectedDisplayRole === draft.role ? <span><RoleChip role={draft.role} ko={ko} /></span> : <span>{roleLabel(selectedDisplayRole, ko)} → <RoleChip role={draft.role} ko={ko} /></span>}</dd>
                    </div>
                    <div>
                      <dt>{t("사이트", "Sites")}</dt>
                      <dd>{previewSites.length > 0 ? <span className="ap-chip-row"><Chips kind="site" max={0} items={previewSites.map((s) => ({ id: s.id, label: s.label }))} /></span>
                        : <span className="ap-muted">{draft.role === "disabled" ? t("없음 (비활성)", "None (disabled)") : t("없음", "None")}</span>}</dd>
                    </div>
                    <div>
                      <dt>{t("기기", "Devices")}</dt>
                      <dd>{previewDevices.length > 0 ? (
                        <ul className="ap-device-list">
                          {previewDevices.map((d) => (
                            <li key={d.id}>
                              <strong>{d.name}</strong>{" "}
                              <span className="ap-muted">
                                · {d.missing ? t("현재 기기 목록에 없음", "not in current device list") : siteLabel(d.site)} · {t("등록 세대", "enrolled generation")} {d.generation}
                              </span>
                            </li>
                          ))}
                        </ul>
                      ) : <span className="ap-muted">{draft.role === "employee" ? t("없음", "None") : t("해당 없음 (직원만)", "None (employee only)")}</span>}</dd>
                    </div>
                    {draft.role === "delegate" && (
                      <div>
                        <dt>{t("위임 권한", "Delegate permissions")}</dt>
                        <dd>{previewGrants.length > 0 ? <span className="ap-chip-row"><Chips kind="grant" max={0} items={previewGrants.map((g) => ({ id: g, label: grantLabel(g, ko) }))} /></span>
                          : <span className="ap-muted">{t("없음", "None")}</span>}</dd>
                      </div>
                    )}
                    <div>
                      <dt>{t("만료", "Expiration")}</dt>
                      <dd>{draft.role === "disabled" ? <span className="ap-muted">{t("없음", "None")}</span>
                        : previewUntil === null ? <span className="ap-muted">{t("만료 없음", "No expiry")}</span>
                        : <span>{formatWhen(previewUntil) ?? t("알 수 없음", "Unknown")}</span>}</dd>
                    </div>
                    {selected.pendingRevocation && (
                      <div>
                        <dt>{t("호스트 상태", "Host status")}</dt>
                        <dd>
                          <span className="ap-pill ap-pill-pending">{t("호스트 철회 대기", "Host withdrawal pending")}</span>
                          <span className="ap-hint">{t("이전 변경의 호스트 확인만 대기 중이며 레지스트리 권한은 이미 제거되었습니다.", "Awaiting host receipt from a prior change; registry authority is already removed.")}</span>
                        </dd>
                      </div>
                    )}
                  </dl>
                  <div className="ap-warnings">
                    {WARNINGS.map((w) => {
                      const [title, body] = w[ko ? "ko" : "en"];
                      return <p key={title}><strong>{title}</strong>{body}</p>;
                    })}
                  </div>
                </div>
              ) : selectedDisplayRole === "admin" ? (
                <div className="ap-readonly">
                  <RoleChip role="admin" ko={ko} />
                  {selected.pendingRevocation && (
                    <p className="ap-note ap-note-warn"><strong>{t("호스트 철회 대기", "Host withdrawal pending")}</strong> {t("레지스트리 권한은 이미 제거되었으며 호스트 확인만 대기 중입니다.", "Registry authority is already removed; only the host receipt is pending.")}</p>
                  )}
                  <p className="ap-note">{t("관리자 권한은 이 패널에서 수정하거나 관리자로 승격할 수 없습니다.", "Administrator access is fixed here; it cannot be edited or elevated to from this panel.")}</p>
                </div>
              ) : (
                <form id={formId} className="ap-form" onSubmit={handleReview} noValidate>
                  {formError && <p className="ap-form-error" role="alert">{formError}</p>}
                  <div className="ap-field">
                    <label htmlFor={`${formId}-role`} className="ap-label">{t("역할", "Role")}</label>
                    <select id={`${formId}-role`} className="ap-select" value={draft.role} onChange={(e) => changeRole(e.target.value as EditRole)}>
                      {EDIT_ROLES.map((role) => <option key={role} value={role}>{roleLabel(role, ko)}</option>)}
                    </select>
                    <p className="ap-hint">{ROLE_DESC[draft.role][ko ? "ko" : "en"]}</p>
                  </div>

                  {draft.role !== "disabled" && (
                    <>
                      <fieldset className="ap-fieldset">
                        <legend className="ap-label">{t("사이트", "Sites")}</legend>
                        <p className="ap-hint">{t("이 구성원에게 설정된 사이트만 선택할 수 있습니다.", "Only sites configured for this member are selectable.")}</p>
                        {siteChoices.length === 0 ? <p className="ap-empty-inline">{t("선택 가능한 사이트가 없습니다.", "No configured sites are available.")}</p> : (
                          <div className="ap-checks">
                            {siteChoices.map((site) => (
                              <label key={site.id} className="ap-check">
                                <input type="checkbox" checked={draft.sites.includes(site.id)} onChange={(e) => toggleSite(site.id, e.target.checked)} />
                                <span>{site.label}{!site.known && <span className="ap-muted"> · {t("이름 없음", "label unavailable")}</span>}</span>
                              </label>
                            ))}
                          </div>
                        )}
                      </fieldset>

                      {draft.role === "delegate" && (
                        <fieldset className="ap-fieldset">
                          <legend className="ap-label">{t("위임 권한", "Delegate permissions")}</legend>
                          <p className="ap-hint">{t("선택한 사이트 범위에서 허용할 권한만 선택합니다.", "Choose only the permissions to delegate within the selected sites.")}</p>
                          <div className="ap-checks">
                            {GRANT_KEYS.map((grant) => (
                              <label key={grant} className="ap-check">
                                <input type="checkbox" checked={draft.grants.includes(grant)} onChange={(e) => toggleGrant(grant, e.target.checked)} />
                                <span>{grantLabel(grant, ko)}</span>
                              </label>
                            ))}
                          </div>
                        </fieldset>
                      )}

                      {draft.role === "employee" && (
                        <fieldset className="ap-fieldset">
                          <legend className="ap-label">{t("기기 배정", "Device assignments")}</legend>
                          <p className="ap-hint">{t("선택한 사이트의 기기만 정확히 배정됩니다. 등록된 세대만 인정되며 추가·미검증 세대는 거부됩니다.", "Only exact devices in the selected sites are assigned. Only enrolled generations are honored; extra or unverified generations are denied.")}</p>
                          {deviceChoices.length === 0 ? (
                            <p className="ap-empty-inline">{draft.sites.length === 0 ? t("먼저 사이트를 선택하세요.", "Select a site first.") : t("선택한 사이트에 배정 가능한 기기가 없습니다.", "No assignable devices in the selected sites.")}</p>
                          ) : (
                            <div className="ap-checks ap-checks-devices">
                              {deviceChoices.map((device) => {
                                const outOfScope = !draft.sites.includes(device.site);
                                const boundGeneration = draft.devices[device.id];
                                const shownGeneration = boundGeneration ?? device.generation;
                                return (
                                  <label key={device.id} className={`ap-check ap-device-check${outOfScope ? " ap-device-out" : ""}`}>
                                    <input type="checkbox" checked={boundGeneration !== undefined} onChange={(e) => toggleDevice(device.id, device.generation, e.target.checked)} />
                                    <span>
                                      <strong>{device.name}</strong>
                                      <span className="ap-muted"> · {siteLabel(device.site)} · {t("등록 세대", "enrolled generation")} {shownGeneration}</span>
                                      {outOfScope && <span className="ap-pill ap-pill-warn">{t("사이트 미선택", "site not selected")}</span>}
                                    </span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                          {unlistedAssigned.length > 0 && (
                            <p className="ap-hint ap-hint-warn">{t(`목록에 없는 기존 기기 ID는 저장 시 제거됩니다: ${unlistedAssigned.join(", ")}`, `Existing device IDs not in the available list will be removed on save: ${unlistedAssigned.join(", ")}`)}</p>
                          )}
                        </fieldset>
                      )}

                      <div className="ap-field">
                        <label htmlFor={`${formId}-until`} className="ap-label">
                          {t("만료 시각", "Expiration")}
                          {draft.role === "delegate" && <span className="ap-required">*</span>}
                          <span className="ap-label-note">{draft.role === "delegate" ? t("필수", "Required") : t("선택", "Optional")}</span>
                        </label>
                        <div className="ap-until-row">
                          <input
                            id={`${formId}-until`} type="datetime-local" className="ap-input" step={60} value={draft.until}
                            onChange={(e) => updateDraft({ until: e.target.value })} required={draft.role === "delegate"} aria-invalid={invalidDraftUntil || pastDraftUntil || undefined}
                          />
                          {draft.until && <Btn variant="quiet" className="ap-btn-small" onClick={() => updateDraft({ until: "" })}>{t("지우기", "Clear")}</Btn>}
                        </div>
                        <p className="ap-hint">{draft.role === "delegate" ? t("위임 접근은 미래 만료 시각이 필수입니다. 만료 후에는 즉시 거부됩니다.", "Delegate access requires a future expiration. It fails closed once expired.") : t("선택 사항이지만 입력할 경우 미래 시각이어야 합니다. 즉시 철회하려면 역할을 비활성으로 변경하세요.", "Optional, but any time you enter must be in the future. To revoke access immediately, set the role to disabled.")}</p>
                        {draft.until && invalidDraftUntil && <p className="ap-hint ap-hint-error">{t("올바른 날짜와 시간을 입력하세요.", "Enter a valid date and time.")}</p>}
                        {pastDraftUntil && <p className="ap-hint ap-hint-warn">{draft.role === "delegate" ? t("만료 시각이 과거입니다. 위임은 미래 시각이 필요합니다.", "This date is in the past; delegate access needs a future time.") : t("만료 시각은 현재보다 미래여야 합니다. 즉시 철회하려면 역할을 비활성으로 변경하세요.", "Expiration must be in the future. To revoke access immediately, set the role to disabled.")}</p>}
                      </div>
                    </>
                  )}
                </form>
              )}
              {revocationEvents.length > 0 && (
                <section className="ap-history" aria-labelledby={historyId}>
                  <h3 id={historyId}>{t("최근 권한 상실 기록", "Recent authority loss")}</h3>
                  <p className="ap-hint">{t("현재 프로필 버전에 기록된 최근 기록입니다. 호스트 철회 대기 상태와는 별개입니다.", "Recent entries recorded on the current profile version. Separate from host withdrawal pending.")}</p>
                  <ul className="ap-history-list">
                    {revocationEvents.map((event, index) => (
                      <li key={`${event.at}-${event.version}-${event.cause}-${index}`} className="ap-history-item">
                        <div className="ap-history-head">
                          <span className="ap-history-cause">{causeLabel(event.cause, ko)}</span>
                          <span className="ap-history-time">{formatWhen(event.at) ?? t("알 수 없음", "Unknown")}</span>
                        </div>
                        <span className="ap-history-counts">{lostCountsLabel(event, ko)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>

            <footer className="ap-drawer-foot">
              {drift ? (
                <>
                  <Btn onClick={closeDrawer} disabled={saving}>{t("취소", "Cancel")}</Btn>
                  <Btn variant="primary" onClick={() => void reloadLatest()} disabled={saving || readBusy || loading}>
                    {reloadingLatest ? t("최신 상태 불러오는 중…", "Loading latest…") : t("최신 상태 불러오기", "Reload latest")}
                  </Btn>
                </>
              ) : submitIssue ? (
                <>
                  <Btn onClick={backoutIssue} disabled={saving || readBusy}>{t("변경 취소", "Back out")}</Btn>
                  <Btn variant="primary" onClick={() => void reloadLatest()} disabled={saving || readBusy || loading}>
                    {reloadingLatest ? t("최신 상태 불러오는 중…", "Loading latest…") : t("최신 상태 불러오기", "Reload latest")}
                  </Btn>
                </>
              ) : step === "confirm" ? (
                <>
                  <Btn onClick={backToEdit} disabled={saving}>{t("뒤로", "Back")}</Btn>
                  <Btn variant="primary" onClick={() => void submit()} disabled={saveBlocked || loading}>
                    {saving ? t("적용 중…", "Applying…") : t("변경 적용", "Apply change")}
                  </Btn>
                </>
              ) : selectedDisplayRole === "admin" ? (
                <Btn variant="primary" onClick={closeDrawer}>{t("닫기", "Close")}</Btn>
              ) : (
                <>
                  <Btn onClick={closeDrawer} disabled={saving}>{t("취소", "Cancel")}</Btn>
                  <Btn type="submit" form={formId} variant="primary" disabled={saveBlocked || loading}>{t("변경 검토", "Review changes")}</Btn>
                </>
              )}
            </footer>
          </aside>
        </div>
      )}
    </section>
  );
}
