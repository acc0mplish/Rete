import {
  useCallback, useEffect, useId, useMemo, useRef, useState,
  type ButtonHTMLAttributes, type FormEvent, type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./accessPanel.css";

type Role = "admin" | "viewer" | "delegate" | "employee" | "disabled";
type EditRole = Exclude<Role, "admin">;
type Member = {
  id: string; label: string; email: string | null; team: string | null; role: Role;
  sites: string[]; configuredSites: string[]; devices: string[]; until: number | null;
  version: number; grants: string[]; pendingRevocation: boolean;
};
type Site = { id: string; label: string };
type Device = { id: string; name: string; site: string; generation: number };
type AccessData = { members: Member[]; sites: Site[]; devices: Device[] };
type Draft = { role: EditRole; sites: string[]; devices: Record<string, number>; until: string; grants: string[] };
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
    ko: ["예상치 못한 서버 응답", "서버가 예상한 접근 목록 형식을 반환하지 않았습니다. 최신 상태를 다시 불러와 확인하세요."],
    en: ["Unexpected server response", "The server did not return the expected access list. Reload to verify the current state."],
  },
  error: {
    ko: ["변경을 확인하지 못함", "변경이 적용되었는지 확인할 수 없습니다. 다시 시도하기 전에 최신 상태를 불러오세요."],
    en: ["Change not confirmed", "The change could not be confirmed. Reload the latest state before trying again."],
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
function isAuthInfo(i: ErrorInfo) { return i.status === 401 || i.status === 403 || /unauth|forbidden|session/i.test(i.code); }
function isUnavailableInfo(i: ErrorInfo) {
  return i.status === 404 || i.status === 405 || i.status === 501 || /not.?found|unknown.?action|unsupported|method|not.?implemented/i.test(i.code);
}
function isAccessData(v: unknown): v is AccessData {
  const d = v && typeof v === "object" ? (v as Partial<AccessData>) : null;
  return !!d && Array.isArray(d.members) && Array.isArray(d.sites) && Array.isArray(d.devices);
}
function configuredSiteIds(member: Member, sites: Site[]) {
  return Array.isArray(member.configuredSites) ? member.configuredSites : sites.map((s) => s.id);
}
function memberName(member: Member) { return member.label.trim() || member.email?.trim() || member.id; }
function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length > 1) return `${parts[0]?.charAt(0) ?? ""}${parts[1]?.charAt(0) ?? ""}`.toUpperCase();
  return Array.from(name.trim()).slice(0, 2).join("").toUpperCase() || "?";
}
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
  const [step, setStep] = useState<"edit" | "confirm">("edit");
  const [formError, setFormError] = useState<string | null>(null);
  const [submitIssue, setSubmitIssue] = useState<{ kind: IssueKind; info?: ErrorInfo } | null>(null);
  const [saving, setSaving] = useState(false);
  const loadSeq = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const saveAbortRef = useRef<AbortController | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const drawerRef = useRef<HTMLElement | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const drawerTitleId = useId();
  const drawerId = useId();
  const formId = useId();

  const load = useCallback(async () => {
    loadSeq.current += 1;
    const seq = loadSeq.current;
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    setLoading(true); setLoadError(null); setFlash(null);
    try {
      const res = await api<AccessData>("access.list", {}, controller.signal);
      if (controller.signal.aborted || seq !== loadSeq.current) return;
      if (!isAccessData(res)) { setData(null); setLoadError({ status: 0, code: "invalid_response" }); return; }
      setData(res);
    } catch (err) {
      if (controller.signal.aborted || seq !== loadSeq.current) return;
      setData(null); setLoadError(errorInfo(err));
      setSelectedId(null); setDraft(null); setStep("edit"); setSubmitIssue(null);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
    return () => { loadAbortRef.current?.abort(); saveAbortRef.current?.abort(); };
  }, [load]);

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
  const now = Date.now();
  const selected = useMemo(() => (data ? data.members.find((m) => m.id === selectedId) ?? null : null), [data, selectedId]);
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
    return data.members.filter((m) => {
      if (roleFilter !== "all" && m.role !== roleFilter) return false;
      if (pendingOnly && !m.pendingRevocation) return false;
      if (!q) return true;
      const haystack = [
        m.label, m.email ?? "", m.team ?? "", m.id, m.role, roleLabel(m.role, ko),
        ...m.sites, ...m.sites.map((id) => siteById.get(id)?.label ?? ""),
        ...m.devices, ...m.devices.map((id) => deviceById.get(id)?.name ?? ""),
        ...m.grants, ...m.grants.map((g) => grantLabel(g, ko)),
      ].join("\n").toLowerCase();
      return haystack.includes(q);
    });
  }, [data, query, roleFilter, pendingOnly, ko, siteById, deviceById]);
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
  const previewDevices = draft && draft.role === "employee" && data ? data.devices.filter((d) => draft.devices[d.id] !== undefined) : [];
  const previewGrants = draft && draft.role === "delegate" ? GRANT_KEYS.filter((g) => draft.grants.includes(g)) : [];
  const issueCopy = submitIssue ? ISSUE_COPY[submitIssue.kind][ko ? "ko" : "en"] : null;

  function restoreFocus() {
    const el = returnFocusRef.current;
    const apply = () => { if (el?.isConnected) el.focus(); else searchRef.current?.focus(); };
    apply();
    window.setTimeout(apply, 0);
  }
  function closeDrawer() {
    if (saving) return;
    saveAbortRef.current?.abort();
    setSelectedId(null); setDraft(null); setStep("edit"); setFormError(null); setSubmitIssue(null);
    restoreFocus();
  }
  function refreshAll() {
    if (loading || saving) return;
    onRefresh();
    void load();
  }
  function clearFilters() { setQuery(""); setRoleFilter("all"); setPendingOnly(false); }
  function openMember(member: Member, trigger: HTMLElement | null) {
    if (loading || saving || !data) return;
    const configured = new Set(configuredSiteIds(member, data.sites));
    const devices: Record<string, number> = {};
    if (member.role === "employee") {
      for (const device of data.devices) if (member.devices.includes(device.id)) devices[device.id] = device.generation;
    }
    returnFocusRef.current = trigger;
    setSelectedId(member.id);
    setDraft({
      role: member.role === "admin" ? "viewer" : member.role,
      sites: member.sites.filter((id) => configured.has(id)),
      devices,
      until: member.role === "admin" || member.role === "disabled" ? "" : toLocalInput(member.until),
      grants: GRANT_KEYS.filter((g) => member.grants.includes(g)),
    });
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
  function handleReview(e?: FormEvent) {
    e?.preventDefault();
    if (!draft || !selected || !data || saving) return;
    setFormError(null);
    const parsed = draft.until ? parseLocalInput(draft.until) : null;
    if (draft.until && parsed === null) { setFormError(t("올바른 만료 날짜와 시간을 입력하세요.", "Enter a valid expiration date and time.")); return; }
    if (draft.role === "delegate") {
      if (parsed === null) { setFormError(t("위임 접근에는 만료 시각이 필수입니다.", "Delegate access requires an expiration date and time.")); return; }
      if (parsed <= Date.now()) { setFormError(t("위임 만료 시각은 현재보다 미래여야 합니다.", "Delegate expiration must be in the future.")); return; }
    }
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
  function buildPayload(member: Member, current: Draft): SetPayload {
    const until = current.role === "disabled" ? null : current.until ? parseLocalInput(current.until) : null;
    const sites = current.role === "disabled" ? [] : siteChoices.filter((s) => current.sites.includes(s.id)).map((s) => s.id);
    const devices = current.role === "employee" && data
      ? data.devices.filter((d) => current.devices[d.id] !== undefined).map((d) => ({ id: d.id, generation: d.generation }))
      : [];
    const grants = current.role === "delegate" ? GRANT_KEYS.filter((g) => current.grants.includes(g)) : [];
    return { id: member.id, version: member.version, role: current.role, sites, devices, until, grants };
  }
  async function submit() {
    if (!selected || !draft || !data || saving) return;
    const payload = buildPayload(selected, draft);
    if (payload.role === "delegate" && (payload.until === null || payload.until <= Date.now())) {
      setStep("edit"); setFormError(t("위임 만료 시각은 현재보다 미래여야 합니다.", "Delegate expiration must be in the future."));
      return;
    }
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    setSaving(true); setSubmitIssue(null);
    try {
      const res = await api<AccessData>("access.set", { ...payload }, controller.signal);
      if (controller.signal.aborted) return;
      if (!isAccessData(res)) { setSubmitIssue({ kind: "invalid" }); return; }
      const target = memberName(selected);
      setData(res); setSelectedId(null); setDraft(null); setStep("edit"); setFormError(null); setSubmitIssue(null);
      setFlash({ target });
      restoreFocus();
      onRefresh();
    } catch (err) {
      if (controller.signal.aborted) return;
      const info = errorInfo(err);
      const kind: IssueKind = isConflictInfo(info) ? "conflict" : isAuthInfo(info) ? "auth" : "error";
      setSubmitIssue({ kind, info });
    } finally {
      if (saveAbortRef.current === controller) { saveAbortRef.current = null; setSaving(false); }
    }
  }
  function backToEdit() { if (!saving) { setStep("edit"); setSubmitIssue(null); setFormError(null); } }
  function reloadLatest() {
    if (saving) return;
    closeDrawer();
    onRefresh();
    void load();
  }
  function backoutIssue() {
    if (saving) return;
    const staleAuth = submitIssue?.kind === "auth";
    closeDrawer();
    if (staleAuth) { onRefresh(); void load(); }
  }
  function handleDrawerKey(e: ReactKeyboardEvent<HTMLElement>) {
    if (e.key === "Escape") { e.stopPropagation(); if (!saving) closeDrawer(); return; }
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

  const activeSiteItems = (ids: string[]) => ids.map((id) => ({ id, label: siteLabel(id) }));
  const activeDeviceItems = (ids: string[]) => ids.map((id) => ({ id, label: deviceLabel(id) }));
  const activeGrantItems = (ids: string[]) => ids.map((id) => ({ id, label: grantLabel(id, ko) }));

  return (
    <section className="access-panel" aria-labelledby={titleId} aria-busy={loading || undefined}>
      <div className="ap-page" aria-hidden={selected && draft ? true : undefined}>
        <header className="ap-head">
          <div className="ap-heading">
            <div className="ap-title-row">
              <h1 id={titleId}>{t("구성원 및 접근 권한", "Members & access")}</h1>
              {data && (
                <span className="ap-total" aria-label={t(`총 ${data.members.length}명`, `${data.members.length} total members`)}>
                  {t(`총 ${data.members.length}명`, `${data.members.length} total`)}
                </span>
              )}
            </div>
            <p className="ap-sub">{t("레지스트리가 실제 접근을 강제합니다. 초대와 계정 생성은 IdP에서 관리합니다.", "The registry enforces effective access. Invitations and account creation are managed by your IdP.")}</p>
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
                <span className="ap-sr">{t("구성원 검색", "Search members")}</span>
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" /><path d="m20 20-3.5-3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
                <input ref={searchRef} type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("이름, 이메일, 부서, 사이트, 기기 검색", "Search name, email, team, site, or device")} autoComplete="off" spellCheck={false} />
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
                      <th scope="col">{t("구성원", "Member")}</th><th scope="col">{t("부서", "Department")}</th><th scope="col">{t("역할", "Role")}</th>
                      <th scope="col">{t("실제 접근", "Actual access")}</th><th scope="col">{t("만료", "Expiration")}</th><th scope="col">{t("편집", "Edit")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMembers.map((member) => {
                      const name = memberName(member);
                      const email = member.email?.trim() ?? "";
                      const team = member.team?.trim() ?? "";
                      const untilText = formatWhen(member.until);
                      const expired = member.until != null && Number.isFinite(member.until) && member.until <= now;
                      const isAdmin = member.role === "admin";
                      const noAccess = member.sites.length === 0 && member.devices.length === 0 && (member.role !== "delegate" || member.grants.length === 0);
                      return (
                        <tr key={member.id} className="ap-row" onClick={(e) => {
                          if ((e.target as HTMLElement).closest("button, a, input, select, textarea")) return;
                          openMember(member, e.currentTarget.querySelector("button"));
                        }}>
                          <td className="ap-col-member">
                            <div className="ap-member">
                              <span className="ap-avatar" aria-hidden="true">{initials(name)}</span>
                              <span className="ap-member-text">
                                <span className="ap-name">{name}</span>
                                <span className="ap-email">{email || t("이메일 없음", "No email")}</span>
                              </span>
                            </div>
                          </td>
                          <td className="ap-col-team" data-label={t("부서", "Department")}><span className="ap-team">{team || t("부서 없음", "No department")}</span></td>
                          <td className="ap-col-role" data-label={t("역할", "Role")}><RoleChip role={member.role} ko={ko} /></td>
                          <td className="ap-col-access" data-label={t("실제 접근", "Actual access")}>
                            <div className="ap-access-list">
                              {isAdmin ? <span className="ap-muted">{t("제한 없는 관리자", "Unrestricted admin")}</span>
                                : member.role === "disabled" || noAccess ? <span className="ap-muted">{t("접근 없음", "No access")}</span>
                                : <>
                                    <Chips kind="site" items={activeSiteItems(member.sites)} />
                                    <Chips kind="device" items={activeDeviceItems(member.devices)} />
                                    {member.role === "delegate" && <Chips kind="grant" items={activeGrantItems(member.grants)} />}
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
                              disabled={loading || saving} aria-haspopup="dialog" aria-expanded={selectedId === member.id} aria-controls={drawerId}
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
          <aside ref={drawerRef} id={drawerId} className="ap-drawer" role="dialog" aria-modal="true" aria-labelledby={drawerTitleId} aria-busy={saving || undefined} tabIndex={-1} onKeyDown={handleDrawerKey}>
            <header className="ap-drawer-head">
              <div className="ap-drawer-head-text">
                <p className="ap-drawer-kicker">{submitIssue ? t("동기화 필요", "Needs reload") : step === "confirm" ? t("변경 확인", "Review change") : selected.role === "admin" ? t("관리자 (읽기 전용)", "Administrator (read-only)") : t("구성원 접근 권한", "Member access")}</p>
                <h2 id={drawerTitleId}>{memberName(selected)}</h2>
                <span className="ap-drawer-contact">
                  <span>{selected.email?.trim() || t("이메일 없음", "No email")}</span>
                  <span>{selected.team?.trim() || t("부서 없음", "No department")}</span>
                </span>
              </div>
              <button type="button" className="ap-drawer-close" onClick={closeDrawer} disabled={saving} aria-label={t("닫기", "Close")}>×</button>
            </header>

            <div className="ap-drawer-body">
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
                        <span className="ap-muted">{selected.email?.trim() || t("이메일 없음", "No email")} · {selected.team?.trim() || t("부서 없음", "No department")}</span>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("역할", "Role")}</dt>
                      <dd>{selected.role === draft.role ? <span><RoleChip role={draft.role} ko={ko} /></span> : <span>{roleLabel(selected.role, ko)} → <RoleChip role={draft.role} ko={ko} /></span>}</dd>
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
                          {previewDevices.map((d) => <li key={d.id}><strong>{d.name}</strong> <span className="ap-muted">· {siteLabel(d.site)} · {t("등록 세대", "enrolled generation")} {d.generation}</span></li>)}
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
              ) : selected.role === "admin" ? (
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
                                return (
                                  <label key={device.id} className={`ap-check ap-device-check${outOfScope ? " ap-device-out" : ""}`}>
                                    <input type="checkbox" checked={draft.devices[device.id] !== undefined} onChange={(e) => toggleDevice(device.id, device.generation, e.target.checked)} />
                                    <span>
                                      <strong>{device.name}</strong>
                                      <span className="ap-muted"> · {siteLabel(device.site)} · {t("등록 세대", "enrolled generation")} {device.generation}</span>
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
                            onChange={(e) => updateDraft({ until: e.target.value })} required={draft.role === "delegate"} aria-invalid={invalidDraftUntil || undefined}
                          />
                          {draft.until && <Btn variant="quiet" className="ap-btn-small" onClick={() => updateDraft({ until: "" })}>{t("지우기", "Clear")}</Btn>}
                        </div>
                        <p className="ap-hint">{draft.role === "delegate" ? t("위임 접근은 미래 만료 시각이 필수입니다. 만료 후에는 즉시 거부됩니다.", "Delegate access requires a future expiration. It fails closed once expired.") : t("선택 사항입니다. 만료된 권한은 즉시 거부됩니다.", "Optional. Expired access fails closed.")}</p>
                        {draft.until && invalidDraftUntil && <p className="ap-hint ap-hint-error">{t("올바른 날짜와 시간을 입력하세요.", "Enter a valid date and time.")}</p>}
                        {pastDraftUntil && <p className="ap-hint ap-hint-warn">{draft.role === "delegate" ? t("만료 시각이 과거입니다. 위임은 미래 시각이 필요합니다.", "This date is in the past; delegate access needs a future time.") : t("만료 시각이 과거입니다. 이대로 저장하면 접근이 거부됩니다.", "This date is in the past; access will be denied if saved.")}</p>}
                      </div>
                    </>
                  )}
                </form>
              )}
            </div>

            <footer className="ap-drawer-foot">
              {submitIssue ? (
                <>
                  <Btn onClick={backoutIssue} disabled={saving}>{t("변경 취소", "Back out")}</Btn>
                  <Btn variant="primary" onClick={reloadLatest} disabled={saving}>{t("최신 상태 불러오기", "Reload latest")}</Btn>
                </>
              ) : step === "confirm" ? (
                <>
                  <Btn onClick={backToEdit} disabled={saving}>{t("뒤로", "Back")}</Btn>
                  <Btn variant="primary" onClick={() => void submit()} disabled={saving}>{saving ? t("적용 중…", "Applying…") : t("변경 적용", "Apply change")}</Btn>
                </>
              ) : selected.role === "admin" ? (
                <Btn variant="primary" onClick={closeDrawer}>{t("닫기", "Close")}</Btn>
              ) : (
                <>
                  <Btn onClick={closeDrawer} disabled={saving}>{t("취소", "Cancel")}</Btn>
                  <Btn type="submit" form={formId} variant="primary" disabled={saving || loading}>{t("변경 검토", "Review changes")}</Btn>
                </>
              )}
            </footer>
          </aside>
        </div>
      )}
    </section>
  );
}
