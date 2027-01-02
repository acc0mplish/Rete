import { Children, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ComponentType, FocusEvent, ReactNode } from "react";
import type { ManagementSession } from "../contracts.ts";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import { IconMonitor, IconTerminal, IconSettings, IconGlobe, IconSun, IconMoon, IconSearch, IconShield, IconHistory, IconGrid, IconLayers, IconClose, IconRefresh, IconLogOut, IconInfo, IconChevron, IconKey, IconServer, IconCpu, IconLink, IconEye, IconBolt, IconShieldCheck, IconWarn } from "../../Icons.tsx";
import {
  CONSOLE_SETTINGS_EVENT, FRAME_SETTINGS_SOURCE, SHELL_DEFAULTS, approvalBadgeCount, badgeCount, browserKorean,
  clearRememberedLanguage, formatBadge,
  FrameApprovalChip, FrameClientOpen, FrameMobileTools, FrameNotifications,
  FrameShortcuts, normalizeSnapshot, resolvedTheme, shellErrorText,
  type LanguagePref, type ShellErrorInfo, type ShellSettings, type ShellSnapshot, type ThemePref,
} from "./FrameTools.tsx";
import { OrganizationSwitch, SessionLock } from "./OrganizationSwitch.tsx";
import {
  canAccessRoute, canSwitchOrganization, parseSessionDuty, restrictedDevicesMode, type SessionDuty,
} from "./EmployeeDesk.tsx";
import "./frame.css";
type Glyph = ComponentType<{ size?: number }>;
type Item = { key: string; href: string; ko: string; en: string; icon: Glyph; admin?: boolean };
type Group = { ko: string; en: string; items: Item[] };
type CommittedLanguage =
  | { readonly kind: "local"; readonly ko: boolean }
  | { readonly kind: "server"; readonly pref: LanguagePref };
const GROUPS: Group[] = [
  { ko: "원격 제어", en: "Remote control", items: [
    { key: "devices", href: "#/console/devices", ko: "장치 관리", en: "Device management", icon: IconMonitor },
    { key: "terminal", href: "#/console/terminal", ko: "원격 CLI", en: "Remote CLI", icon: IconTerminal, admin: true },
    { key: "clients", href: "#/manage/clients", ko: "고급 장치 관리", en: "Advanced device management", icon: IconServer } ] },
  { ko: "보안 · 운영", en: "Security & operations", items: [
    { key: "groups", href: "#/console/groups", ko: "그룹 및 정책", en: "Groups & policies", icon: IconKey, admin: true },
    { key: "modules", href: "#/console/modules", ko: "모듈 관리", en: "Module management", icon: IconCpu, admin: true },
    { key: "approval", href: "#/console/approval", ko: "OTP · 원격 승인", en: "OTP & remote approval", icon: IconShieldCheck, admin: true },
    { key: "webhooks", href: "#/console/webhooks", ko: "웹훅 · 알림", en: "Webhooks & alerts", icon: IconLink, admin: true },
    { key: "audit", href: "#/console/audit", ko: "감사 로그", en: "Audit log", icon: IconEye, admin: true },
    { key: "analytics", href: "#/console/analytics", ko: "리소스 분석", en: "Resource analytics", icon: IconBolt, admin: true },
    { key: "members", href: "#/console/members", ko: "조직 및 권한", en: "Organization & permissions", icon: IconShield, admin: true },
    { key: "organization", href: "#/manage/organization", ko: "등록 및 배포", en: "Enrollment & deployment", icon: IconGlobe, admin: true } ] },
  { ko: "업무", en: "Work", items: [
    { key: "support", href: "#/console/support", ko: "지원 대기열", en: "Support queue", icon: IconHistory },
    { key: "rooms", href: "#/console/rooms", ko: "협업 룸", en: "Collaboration rooms", icon: IconLayers },
    { key: "teams", href: "#/console/teams", ko: "팀 디렉터리", en: "Team directory", icon: IconGrid, admin: true },
    { key: "monitoring", href: "#/console/monitoring", ko: "모니터링", en: "Monitoring", icon: IconMonitor, admin: true } ] },
];
const SETTINGS: Item = { key: "settings", href: "#/console/settings", ko: "계정 및 설정", en: "Account & settings", icon: IconSettings };
const ALL_ITEMS = [...GROUPS.flatMap((group) => group.items), SETTINGS];
const APPROVAL_CHANGED_EVENT = "rete:approval-changed";
const BRAND_ICON = new URL("../../../../public/icon.svg", import.meta.url).href;
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
function itemLabel(item: Item, ko: boolean, dutyState: SessionDuty): string {
  if (dutyState.kind === "restricted" && dutyState.duty.role === "employee" && item.key === "devices") {
    return ko ? "내 담당 기기" : "My devices";
  }
  return ko ? item.ko : item.en;
}
export interface ConsoleFrameProps { session: ManagementSession; sessionRevision: string; ko: boolean; onRefresh: () => void; onLogout: () => void; admin: boolean; route: string; onLanguage: (remember?: boolean) => void; onSearch: () => void; children: ReactNode }

function errorInfo(error: unknown): ShellErrorInfo {
  if (error instanceof ConsoleError) {
    return {
      status: Number.isFinite(error.status) ? error.status : 0,
      code: typeof error.code === "string" && error.code ? error.code : "error",
    };
  }
  if (typeof error === "object" && error !== null) {
    const candidate = error as { status?: unknown; code?: unknown };
    if (typeof candidate.status === "number" && Number.isFinite(candidate.status)) {
      return { status: candidate.status, code: typeof candidate.code === "string" ? candidate.code : "error" };
    }
  }
  return { status: 0, code: "network" };
}

function isAbort(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ((error as { name?: unknown }).name === "AbortError") return true;
  }
  return error instanceof ConsoleError && error.code === "aborted";
}

function initialTheme(): ThemePref {
  if (typeof document === "undefined") return "system";
  const attr = document.querySelector<HTMLElement>(".rete-portal")?.dataset.reteTheme;
  return attr === "light" ? "light" : attr === "dark" ? "dark" : "system";
}

function systemLight(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-color-scheme: light)").matches;
}

function formatSynced(value: string, ko: boolean): { label: string; valid: boolean } {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { label: value, valid: false };
  try {
    return {
      label: new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
      }).format(date),
      valid: true,
    };
  } catch {
    return { label: value, valid: false };
  }
}

function scopeIdentity(session: ManagementSession): string {
  const sites = session.scope.sites.map((site) => site.id).sort();
  const groups = session.scope.groups.map((group) => `${group.siteId}:${group.id}`).sort();
  const systems = session.scope.os.map((system) => system.id).sort();
  return JSON.stringify([
    session.organization.id,
    session.principal.id,
    session.scopeRevision,
    sites,
    groups,
    systems,
  ]);
}

function isMobileViewport(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function") return window.matchMedia("(max-width: 900px)").matches;
  return window.innerWidth <= 900;
}

function isVisibleFocusable(element: HTMLElement | null): boolean {
  if (!element || !element.isConnected) return false;
  if (element.hasAttribute("disabled")) return false;
  if (element.getAttribute("aria-disabled") === "true") return false;
  if (element.getAttribute("aria-hidden") === "true") return false;
  if (element.closest("[inert]") || element.closest('[aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function drawerFocusables(container: HTMLElement): HTMLElement[] {
  const selector = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(
    (element) => element.tabIndex >= 0 && isVisibleFocusable(element),
  );
}

function scheduleFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  const id = window.setTimeout(callback, 16);
  return () => window.clearTimeout(id);
}

export function ConsoleFrame({ session, sessionRevision, ko, onRefresh, onLogout, admin, route, onLanguage, onSearch, children }: ConsoleFrameProps) {
  const api = useConsoleApi();
  const dutyState = parseSessionDuty(session);
  const restricted = dutyState.kind !== "none";
  const allowOrganizationSwitch = dutyState.kind === "none" ||
    (dutyState.kind === "restricted" && canSwitchOrganization(dutyState.duty));
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [profile, setProfile] = useState(false);
  const [snapshot, setSnapshot] = useState<ShellSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [shellError, setShellError] = useState<ShellErrorInfo | null>(null);
  const [acking, setAcking] = useState<string | "all" | null>(null);
  const [desktopSwitching, setDesktopSwitching] = useState(false);
  const [mobileSwitching, setMobileSwitching] = useState(false);
  const [approvalInvalidated, setApprovalInvalidated] = useState(false);
  const [approvalSideCountState, setApprovalSideCount] = useState<number | null | undefined>(undefined);
  const [themePref, setThemePref] = useState<ThemePref>(initialTheme);
  const [prefersLight, setPrefersLight] = useState<boolean>(systemLight);
  const root = useRef<HTMLDivElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef(false);
  const drawerFocusGen = useRef(0);
  const cancelDrawerFrame = useRef<(() => void) | null>(null);
  const profileRef = useRef<HTMLDivElement>(null);
  const profileBtn = useRef<HTMLButtonElement>(null);
  const snapshotRef = useRef<ShellSnapshot | null>(null);
  const sessionScopeRef = useRef(scopeIdentity(session));
  sessionScopeRef.current = scopeIdentity(session);
  const readAbort = useRef<AbortController | null>(null);
  const readSeq = useRef(0);
  const approvalEpochRef = useRef(0);
  const approvalInvalidatedRef = useRef(false);
  const requestSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const appliedApprovalSourceRef = useRef(0);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const ackingRef = useRef(false);
  const queuedSaveRef = useRef<Partial<ShellSettings> | null>(null);
  const pendingThemeRef = useRef<ThemePref | null>(null);
  const pendingLanguageRef = useRef<boolean | null>(null);
  const committedThemeRef = useRef<ThemePref>(themePref);
  const committedLanguageRef = useRef<CommittedLanguage>({ kind: "local", ko });
  const koRef = useRef(ko);
  const onLanguageRef = useRef(onLanguage);
  const loadRef = useRef<(initial: boolean, broadcast?: boolean) => void>(() => {});
  const saveRef = useRef<(patch: Partial<ShellSettings>) => void>(() => {});
  drawerRef.current = drawer;

  const cancelDrawerFocus = useCallback(() => {
    drawerFocusGen.current += 1;
    cancelDrawerFrame.current?.();
    cancelDrawerFrame.current = null;
  }, []);

  const releaseInert = useCallback(() => {
    mainRef.current?.removeAttribute("inert");
  }, []);

  const setSidebarInert = useCallback((inert: boolean) => {
    const element = sidebar.current;
    if (!element) return;
    if (inert) element.setAttribute("inert", "");
    else element.removeAttribute("inert");
  }, []);

  const focusMenuButton = useCallback(() => {
    const button = menuBtn.current;
    if (button && isVisibleFocusable(button)) button.focus({ preventScroll: true });
  }, []);

  const closeDrawer = useCallback((restore = false) => {
    if (!drawerRef.current) return;
    drawerRef.current = false;
    cancelDrawerFocus();
    releaseInert();
    setSidebarInert(isMobileViewport());
    setDrawer(false);
    if (restore) focusMenuButton();
  }, [cancelDrawerFocus, releaseInert, setSidebarInert, focusMenuButton]);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const rootElement = document.documentElement;
    if (!rootElement || typeof rootElement.getAttribute !== "function") return;
    const previous = rootElement.getAttribute("lang");
    return () => {
      if (typeof document === "undefined") return;
      const currentRoot = document.documentElement;
      if (!currentRoot) return;
      if (previous === null) {
        if (typeof currentRoot.removeAttribute === "function") currentRoot.removeAttribute("lang");
      } else if (typeof currentRoot.setAttribute === "function") {
        currentRoot.setAttribute("lang", previous);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const rootElement = document.documentElement;
    if (!rootElement || typeof rootElement.setAttribute !== "function") return;
    rootElement.setAttribute("lang", ko ? "ko" : "en");
  }, [ko]);

  const validDuty = dutyState.kind === "none" || dutyState.kind === "restricted";
  const theme = resolvedTheme(themePref, prefersLight);
  const settings = snapshot?.settings ?? SHELL_DEFAULTS;
  const badges = snapshot?.badges ?? {};
  const destinations = snapshot?.destinations ?? {};
  const approvalSideCount = approvalInvalidated
    ? null
    : approvalSideCountState !== undefined
      ? approvalSideCountState
      : approvalBadgeCount(badges);
  const approvalCount = admin && !restricted ? approvalSideCount : null;
  const orgSwitching = desktopSwitching || mobileSwitching;
  const organization = { id: session.organization.id, label: session.organization.label };
  const current = ALL_ITEMS.find((item) => item.key === route);
  const pageTitle = current !== undefined && canAccessRoute(dutyState, current.key)
    ? itemLabel(current, ko, dutyState)
    : restricted
      ? (ko ? "접근 권한 없음" : "Access denied")
      : ko ? "콘솔" : "Console";
  const summaryOnly = restrictedDevicesMode(dutyState) === "summary";
  const canSearch = !restricted || (canAccessRoute(dutyState, "devices") && !summaryOnly);
  const empty = Children.toArray(children).filter((child) => !(typeof child === "string" && child.trim() === "")).length === 0;
  const initial = (session.principal.label.trim().charAt(0) || "R").toUpperCase();
  const synced = formatSynced(session.syncedAt, ko);
  const syncProblem = shellError
    ? shellErrorText(shellError, ko)
    : !synced.valid
      ? (ko ? "동기화 시각을 확인할 수 없습니다" : "Sync time is invalid")
      : null;
  const footerState = syncProblem ? "error" : loading ? "loading" : "ready";
  const themeLabel = theme === "dark" ? (ko ? "라이트 테마로 전환" : "Switch to light theme") : (ko ? "다크 테마로 전환" : "Switch to dark theme");
  const collapseLabel = collapsed ? (ko ? "사이드바 펼치기" : "Expand sidebar") : (ko ? "사이드바 접기" : "Collapse sidebar");

  const acceptSnapshot = useCallback((next: ShellSnapshot, seq: number): boolean => {
    const applied = snapshotRef.current;
    if (applied === null) {
      if (seq <= appliedSeqRef.current) return false;
    } else if (next.revision < applied.revision) {
      return false;
    } else if (next.revision === applied.revision && seq <= appliedSeqRef.current) {
      return false;
    }
    // Sequence ordering only applies within an accepted revision; a newer revision may arrive with an older seq.
    appliedSeqRef.current = seq;
    snapshotRef.current = next;
    setSnapshot(next);
    if (next.settingsFromServer === false) {
      pendingThemeRef.current = null;
      pendingLanguageRef.current = null;
      return true;
    }
    const incoming = next.settings;
    committedThemeRef.current = incoming.theme;
    if (pendingThemeRef.current !== null) {
      pendingThemeRef.current = null;
    } else {
      setThemePref(incoming.theme);
    }
    if (incoming.language === "system") {
      pendingLanguageRef.current = null;
      committedLanguageRef.current = { kind: "server", pref: "system" };
      clearRememberedLanguage();
      const target = browserKorean();
      if (target !== koRef.current) {
        pendingLanguageRef.current = target;
        onLanguageRef.current(false);
      }
    } else {
      committedLanguageRef.current = { kind: "server", pref: incoming.language };
      const target = incoming.language === "ko";
      if (pendingLanguageRef.current !== null) {
        pendingLanguageRef.current = null;
      } else if (target !== koRef.current) {
        pendingLanguageRef.current = target;
        onLanguageRef.current(true);
      }
    }
    return true;
  }, []);

  const invalidateApproval = useCallback(() => {
    approvalInvalidatedRef.current = true;
    setApprovalInvalidated(true);
  }, []);

  const acceptReadApproval = useCallback((next: ShellSnapshot, approvalEpoch: number, approvalSource: number) => {
    if (approvalEpochRef.current !== approvalEpoch) return;
    if (approvalSource > appliedApprovalSourceRef.current) {
      appliedApprovalSourceRef.current = approvalSource;
      setApprovalSideCount(approvalBadgeCount(next.badges));
    }
    approvalInvalidatedRef.current = false;
    setApprovalInvalidated(false);
  }, []);

  const acceptWriteApproval = useCallback((next: ShellSnapshot, approvalEpoch: number, approvalSource: number) => {
    if (approvalInvalidatedRef.current || approvalEpochRef.current !== approvalEpoch) return;
    if (approvalSource <= appliedApprovalSourceRef.current) return;
    appliedApprovalSourceRef.current = approvalSource;
    setApprovalSideCount(approvalBadgeCount(next.badges));
  }, []);

  const loadShell = useCallback(async (initialLoad: boolean, broadcast = false) => {
    const approvalEpoch = approvalEpochRef.current;
    const seq = ++requestSeqRef.current;
    const approvalSource = seq;
    readSeq.current += 1;
    const readId = readSeq.current;
    readAbort.current?.abort();
    const controller = new AbortController();
    readAbort.current = controller;
    if (initialLoad || snapshotRef.current === null) {
      setLoading(true);
      setShellError(null);
    }
    try {
      const raw = await api<unknown>("shell.read", {}, controller.signal);
      if (controller.signal.aborted || readId !== readSeq.current) return;
      const next = normalizeSnapshot(raw);
      if (!next) {
        invalidateApproval();
        setShellError({ status: 0, code: "invalid_response" });
        return;
      }
      const accepted = acceptSnapshot(next, seq);
      acceptReadApproval(next, approvalEpoch, approvalSource);
      if (!accepted) return;
      setShellError(null);
      if (broadcast && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(CONSOLE_SETTINGS_EVENT, {
          detail: {
            source: FRAME_SETTINGS_SOURCE, snapshot: next,
            scope: sessionScopeRef.current, api,
          },
        }));
      }
      const queued = queuedSaveRef.current;
      if (queued) {
        queuedSaveRef.current = null;
        saveRef.current(queued);
      }
    } catch (error) {
      if (controller.signal.aborted || readId !== readSeq.current || isAbort(error)) return;
      invalidateApproval();
      setShellError(errorInfo(error));
    } finally {
      if (readId === readSeq.current) {
        setLoading(false);
        readAbort.current = null;
      }
    }
  }, [api, acceptSnapshot, acceptReadApproval, invalidateApproval]);

  const restoreCommittedTheme = useCallback(() => {
    setThemePref(committedThemeRef.current);
  }, []);

  const restoreCommittedLanguage = useCallback(() => {
    const committed = committedLanguageRef.current;
    if (committed.kind === "local") {
      if (committed.ko !== koRef.current) onLanguageRef.current(true);
      return;
    }
    if (committed.pref === "system") {
      clearRememberedLanguage();
      const target = browserKorean();
      if (target !== koRef.current) onLanguageRef.current(false);
      return;
    }
    const target = committed.pref === "ko";
    if (target !== koRef.current) onLanguageRef.current(true);
  }, []);

  const rollbackSettings = useCallback((patch: Partial<ShellSettings>) => {
    if (
      patch.theme !== undefined &&
      (pendingThemeRef.current === null || pendingThemeRef.current === patch.theme)
    ) {
      pendingThemeRef.current = null;
      restoreCommittedTheme();
    }
    if (patch.language !== undefined) {
      const optimistic = patch.language === "ko" ? true : patch.language === "en" ? false : null;
      if (
        pendingLanguageRef.current === null ||
        optimistic === null ||
        pendingLanguageRef.current === optimistic
      ) {
        pendingLanguageRef.current = null;
        restoreCommittedLanguage();
      }
    }
  }, [restoreCommittedLanguage, restoreCommittedTheme]);

  const saveSettings = useCallback((patch: Partial<ShellSettings>) => {
    saveChain.current = saveChain.current.catch(() => undefined).then(async () => {
      const currentSnapshot = snapshotRef.current;
      if (!currentSnapshot) return;
      const approvalEpoch = approvalEpochRef.current;
      const seq = ++requestSeqRef.current;
      try {
        const raw = await api<unknown>("shell.save", { revision: currentSnapshot.revision, settings: patch });
        const next = normalizeSnapshot(raw);
        if (!next) {
          rollbackSettings(patch);
          setShellError({ status: 0, code: "invalid_response" });
          return;
        }
        if (next.settingsFromServer === false) {
          if (patch.theme !== undefined) committedThemeRef.current = patch.theme;
          if (patch.language !== undefined) {
            const nextKo = patch.language === "ko" ? true : patch.language === "en" ? false : browserKorean();
            committedLanguageRef.current = { kind: "local", ko: nextKo };
          }
        }
        const latest = snapshotRef.current;
        const revisionRegressed = latest !== null && next.revision < latest.revision;
        const accepted = acceptSnapshot(next, seq);
        if (!accepted) {
          // The committing write answered with a snapshot older than the one already
          // applied (by issuance order or revision). Keep the optimistic theme/language
          // choice, record the committed settings that are not older than the applied
          // snapshot, and re-read so the write is not lost from the visible snapshot.
          if (next.settingsFromServer !== false && !revisionRegressed) {
            if (patch.theme !== undefined) committedThemeRef.current = patch.theme;
            if (patch.language !== undefined) committedLanguageRef.current = { kind: "server", pref: patch.language };
          }
          acceptWriteApproval(next, approvalEpoch, seq);
          loadRef.current(false, true);
          return;
        }
        acceptWriteApproval(next, approvalEpoch, seq);
        setShellError(null);
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent(CONSOLE_SETTINGS_EVENT, {
            detail: {
              source: FRAME_SETTINGS_SOURCE, snapshot: next,
              scope: sessionScopeRef.current, api,
            },
          }));
        }
      } catch (error) {
        rollbackSettings(patch);
        if (isAbort(error)) return;
        const info = errorInfo(error);
        setShellError(info);
        if (info.status === 409) loadRef.current(false);
      }
    });
  }, [api, acceptSnapshot, acceptWriteApproval, rollbackSettings]);

  const ackNotifications = useCallback((ids: readonly string[]) => {
    if (ids.length === 0 || ackingRef.current) return;
    ackingRef.current = true;
    setAcking(ids.length > 1 ? "all" : ids[0] ?? null);
    saveChain.current = saveChain.current.catch(() => undefined).then(async () => {
      let ok = true;
      try {
        for (const id of ids) {
          const approvalEpoch = approvalEpochRef.current;
          const seq = ++requestSeqRef.current;
          const raw = await api<unknown>("shell.ack", { id });
          const next = normalizeSnapshot(raw);
          if (!next) {
            setShellError({ status: 0, code: "invalid_response" });
            ok = false;
            break;
          }
          const accepted = acceptSnapshot(next, seq);
          acceptWriteApproval(next, approvalEpoch, seq);
          if (!accepted) loadRef.current(false, true);
        }
        if (ok) setShellError(null);
      } catch (error) {
        if (!isAbort(error)) setShellError(errorInfo(error));
      } finally {
        ackingRef.current = false;
        setAcking(null);
      }
    });
  }, [api, acceptSnapshot, acceptWriteApproval]);

  useEffect(() => {
    koRef.current = ko;
    if (pendingLanguageRef.current === ko) pendingLanguageRef.current = null;
    onLanguageRef.current = onLanguage;
    loadRef.current = (initialLoad, broadcast) => { void loadShell(initialLoad, broadcast); };
    saveRef.current = saveSettings;
  });

  useEffect(() => {
    void loadShell(true);
    return () => {
      readSeq.current += 1;
      readAbort.current?.abort();
    };
  }, [loadShell]);

  useEffect(() => {
    const onSettings = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      const source = typeof detail === "object" && detail !== null && !Array.isArray(detail)
        ? (detail as { source?: unknown }).source
        : undefined;
      if (source === FRAME_SETTINGS_SOURCE) return;
      if (source === "appearance") {
        if (typeof detail !== "object" || detail === null || Array.isArray(detail)) return;
        const record = detail as Record<string, unknown>;
        if (!Object.prototype.hasOwnProperty.call(record, "snapshot")) {
          void loadShell(false);
          return;
        }
        if (record.api !== api || record.scope !== sessionScopeRef.current) return;
        const next = normalizeSnapshot(record.snapshot);
        if (!next) return;
        const applied = snapshotRef.current;
        const adopted: ShellSnapshot = applied === null
          ? next
          : {
              ...applied,
              settings: next.settings,
              settingsFromServer: next.settingsFromServer,
              revision: next.revision,
            };
        const seq = ++requestSeqRef.current;
        if (acceptSnapshot(adopted, seq)) {
          setLoading(false);
          setShellError(null);
          const queued = queuedSaveRef.current;
          if (queued) {
            queuedSaveRef.current = null;
            saveRef.current(queued);
          }
        }
        return;
      }
      void loadShell(false);
    };
    window.addEventListener(CONSOLE_SETTINGS_EVENT, onSettings);
    return () => window.removeEventListener(CONSOLE_SETTINGS_EVENT, onSettings);
  }, [api, acceptSnapshot, loadShell]);

  useEffect(() => {
    const onApprovalChanged = () => {
      approvalEpochRef.current += 1;
      invalidateApproval();
      void loadShell(false);
    };
    window.addEventListener(APPROVAL_CHANGED_EVENT, onApprovalChanged);
    return () => window.removeEventListener(APPROVAL_CHANGED_EVENT, onApprovalChanged);
  }, [invalidateApproval, loadShell]);

  useEffect(() => {
    const portal = root.current?.closest<HTMLElement>(".rete-portal")
      ?? document.querySelector<HTMLElement>(".rete-portal");
    if (!portal) return;
    portal.dataset.reteTheme = theme;
    document.documentElement.dataset.retePortalTheme = theme;
  }, [theme]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    const update = () => setPrefersLight(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector<HTMLElement>('a[aria-current="page"]');
    if (!active) return;
    const navRect = nav.getBoundingClientRect();
    const itemRect = active.getBoundingClientRect();
    const margin = 8;
    if (itemRect.top < navRect.top + margin) {
      nav.scrollTop -= navRect.top + margin - itemRect.top;
    } else if (itemRect.bottom > navRect.bottom - margin) {
      nav.scrollTop += itemRect.bottom - (navRect.bottom - margin);
    }
  }, [route, admin, collapsed, drawer, snapshot]);

  useEffect(() => {
    if (!profile) return;
    const close = (e: PointerEvent) => { if (!profileRef.current?.contains(e.target as Node)) setProfile(false); };
    document.addEventListener("pointerdown", close);
    profileRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    return () => document.removeEventListener("pointerdown", close);
  }, [profile]);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    if (drawer) main.setAttribute("inert", "");
    else main.removeAttribute("inert");
    return () => { main.removeAttribute("inert"); };
  }, [drawer]);

  useEffect(() => {
    setSidebarInert(!drawer && isMobileViewport());
  }, [drawer, setSidebarInert]);

  useEffect(() => {
    if (!drawer) return;
    const sidebarEl = sidebar.current;
    if (!sidebarEl) return;
    if (!isMobileViewport()) { setDrawer(false); return; }
    setSidebarInert(false);
    const gen = ++drawerFocusGen.current;
    let attempts = 0;
    const focusClose = () => {
      if (gen !== drawerFocusGen.current) return;
      const target = closeBtn.current ?? sidebarEl.querySelector<HTMLElement>(".rc-drawer-close");
      if (target && isVisibleFocusable(target)) target.focus({ preventScroll: true });
    };
    const verify = () => {
      cancelDrawerFrame.current = null;
      if (gen !== drawerFocusGen.current) return;
      const active = document.activeElement;
      if (active && sidebarEl.contains(active)) return;
      const onMenuOrBody = active === null || active === document.body || active === document.documentElement || active === menuBtn.current;
      if (!onMenuOrBody) return;
      focusClose();
      attempts += 1;
      if (attempts < 2) cancelDrawerFrame.current = scheduleFrame(verify);
    };
    focusClose();
    cancelDrawerFrame.current = scheduleFrame(verify);
    return () => {
      cancelDrawerFrame.current?.();
      cancelDrawerFrame.current = null;
      if (gen === drawerFocusGen.current) drawerFocusGen.current += 1;
    };
  }, [drawer, setSidebarInert]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 900px)");
    const onChange = () => {
      const sidebarEl = sidebar.current;
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (media.matches) {
        if (drawerRef.current) {
          setSidebarInert(false);
          return;
        }
        setSidebarInert(true);
        if (active && sidebarEl?.contains(active) && !isVisibleFocusable(active)) {
          const menu = menuBtn.current;
          if (menu && isVisibleFocusable(menu)) menu.focus({ preventScroll: true });
          else active.blur();
        }
        return;
      }
      cancelDrawerFocus();
      releaseInert();
      setSidebarInert(false);
      if (drawerRef.current) setDrawer(false);
      if (!sidebarEl || !active) return;
      if (active !== menuBtn.current && !sidebarEl.contains(active)) return;
      if (isVisibleFocusable(active)) return;
      const fallback = sidebarEl.querySelector<HTMLElement>('a[aria-current="page"]')
        ?? sidebarEl.querySelector<HTMLElement>('.rc-nav a')
        ?? sidebarEl.querySelector<HTMLElement>('.rc-collapse')
        ?? sidebarEl.querySelector<HTMLElement>('a[href], button');
      if (fallback && isVisibleFocusable(fallback)) fallback.focus({ preventScroll: true });
      else active.blur();
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [cancelDrawerFocus, releaseInert, setSidebarInert]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (orgSwitching) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (canSearch) {
          e.preventDefault();
          closeDrawer(false);
          releaseInert();
          onSearch();
        }
        return;
      }
      if (orgSwitching) return;
      if (e.key === "Tab" && drawer) {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const sidebarEl = sidebar.current;
        if (!sidebarEl) return;
        const focusables = drawerFocusables(sidebarEl);
        if (focusables.length === 0) { e.preventDefault(); return; }
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const index = active ? focusables.indexOf(active) : -1;
        if (e.shiftKey) {
          if (index <= 0) {
            e.preventDefault();
            focusables[focusables.length - 1]?.focus();
          }
        } else if (index === -1 || index === focusables.length - 1) {
          e.preventDefault();
          focusables[0]?.focus();
        }
        return;
      }
      if (e.key !== "Escape") return;
      if (profile) { setProfile(false); profileBtn.current?.focus(); }
      if (drawer) { e.preventDefault(); closeDrawer(true); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [profile, drawer, onSearch, canSearch, closeDrawer, releaseInert, orgSwitching]);

  const handleLockStart = useCallback(() => {
    closeDrawer(false);
    releaseInert();
  }, [closeDrawer, releaseInert]);

  const onNav = () => { setProfile(false); closeDrawer(true); };
  const handleBlur = (e: FocusEvent<HTMLElement>) => {
    const next = e.relatedTarget as Node | null;
    if (drawer && next && !e.currentTarget.contains(next) && !menuBtn.current?.contains(next)) {
      closeDrawer(false);
    }
  };

  const persistSettings = (patch: Partial<ShellSettings>) => {
    if (snapshotRef.current) saveSettings(patch);
    else queuedSaveRef.current = { ...(queuedSaveRef.current ?? {}), ...patch };
  };

  const toggleTheme = () => {
    const next: ThemePref = theme === "dark" ? "light" : "dark";
    pendingThemeRef.current = next;
    setThemePref(next);
    persistSettings({ theme: next });
  };

  const toggleLanguage = () => {
    const nextKo = !ko;
    pendingLanguageRef.current = nextKo;
    onLanguage(true);
    persistSettings({ language: nextKo ? "ko" : "en" });
  };

  const handleRefresh = () => {
    onRefresh();
    void loadShell(false);
  };

  const retryShell = () => { void loadShell(false); };

  return (
    <div
      ref={root}
      className="rc-shell"
      data-collapsed={collapsed ? "true" : "false"}
      data-drawer={drawer ? "open" : "closed"}
      data-preset={settings.preset}
      data-surface={settings.surface}
      data-font={settings.font}
      data-density={settings.density}
      data-radius={settings.radius}
      data-motion={settings.motion}
      data-settings-sync={footerState}
    >
      <aside ref={sidebar} id="rc-sidebar" className="rc-sidebar" aria-label={ko ? "콘솔 탐색" : "Console navigation"} onBlur={handleBlur}>
        <div className="rc-brand">
          <img className="rc-brand-img" src={BRAND_ICON} alt="" width={28} height={28} />
          <div className="rc-brand-text"><strong>Rete</strong><span>Admin Console</span></div>
          <button type="button" className="rc-icon-btn rc-collapse" onClick={() => setCollapsed((v) => !v)} aria-label={collapseLabel} aria-expanded={!collapsed} title={collapseLabel}><IconChevron size={16} /></button>
          <button ref={closeBtn} type="button" className="rc-icon-btn rc-drawer-close" onClick={() => closeDrawer(true)} aria-label={ko ? "메뉴 닫기" : "Close menu"}><IconClose size={18} /></button>
        </div>
        <nav ref={navRef} className="rc-nav" aria-label={ko ? "주 메뉴" : "Main menu"}>
          {GROUPS.map((group) => {
            const items = group.items.filter((item) =>
              (!item.admin || admin) && canAccessRoute(dutyState, item.key));
            if (!items.length) return null;
            return (
              <div className="rc-group" key={group.en}>
                <div className="rc-group-label" title={ko ? group.ko : group.en}>{ko ? group.ko : group.en}</div>
                {items.map((item) => {
                  const Icon = item.icon;
                  const label = itemLabel(item, ko, dutyState);
                  const count: number | null = item.key === "approval" ? approvalSideCount : badgeCount(badges, item.key);
                  const unavailable = item.key === "approval" && count === null;
                  const badgeText = unavailable ? "—" : count !== null && count > 0 ? formatBadge(count) : null;
                  const navLabel = unavailable
                    ? (ko ? `${label}, 건수를 확인할 수 없음` : `${label}, count unavailable`)
                    : badgeText ? (ko ? `${label}, ${badgeText}개` : `${label}, ${badgeText}`) : label;
                  return (
                    <a
                      key={item.key}
                      href={item.href}
                      aria-label={navLabel}
                      aria-current={route === item.key ? "page" : undefined}
                      title={badgeText ? `${label} (${badgeText})` : label}
                      onClick={onNav}
                    >
                      <Icon size={18} />
                      <span className="rc-nav-label">{label}</span>
                      {badgeText && <span className="rc-nav-count" aria-hidden="true">{badgeText}</span>}
                    </a>
                  );
                })}
              </div>
            );
          })}
        </nav>
        <div className="rc-side-bottom">
          {!restricted && <FrameShortcuts ko={ko} destinations={destinations} collapsed={collapsed} />}
          <div className="rc-side-foot">
            <a
              href={SETTINGS.href}
              aria-label={ko ? SETTINGS.ko : SETTINGS.en}
              aria-current={route === SETTINGS.key ? "page" : undefined}
              title={ko ? SETTINGS.ko : SETTINGS.en}
              onClick={onNav}
            >
              <IconSettings size={18} /><span className="rc-nav-label">{ko ? SETTINGS.ko : SETTINGS.en}</span>
            </a>
          </div>
        </div>
      </aside>
      {drawer && <button type="button" className="rc-scrim" aria-label={ko ? "메뉴 닫기" : "Close menu"} onClick={() => closeDrawer(true)} onMouseDown={(e) => e.preventDefault()} tabIndex={-1} />}
      <div ref={mainRef} className="rc-main">
        <header className="rc-header">
          <button ref={menuBtn} type="button" className="rc-icon-btn rc-menu" onClick={() => { setProfile(false); setSidebarInert(false); setDrawer(true); }} aria-label={ko ? "메뉴 열기" : "Open menu"} aria-controls="rc-sidebar" aria-expanded={drawer}><span className="rc-burger" aria-hidden="true" /></button>
          <nav className="rc-crumbs" aria-label={ko ? "현재 위치" : "Breadcrumb"}>
            <span className="rc-crumb-brand">Rete</span>
            <span className="rc-sep" aria-hidden="true">/</span>
            {allowOrganizationSwitch ? (
              <OrganizationSwitch
                sessionRevision={sessionRevision}
                organization={organization}
                ko={ko}
                onRefresh={onRefresh}
                onSwitchingChange={setDesktopSwitching}
              />
            ) : (
              <span>{organization.label}</span>
            )}
            <span className="rc-sep" aria-hidden="true">/</span>
            <strong>{pageTitle}</strong>
          </nav>
          <div className="rc-actions">
            {canSearch && <button type="button" className="rc-icon-btn rc-search" onClick={onSearch} aria-label={ko ? "빠른 검색" : "Quick search"} title={ko ? "빠른 검색" : "Quick search"}><IconSearch size={18} /><kbd>{IS_MAC ? "⌘K" : "Ctrl K"}</kbd></button>}
            {admin && !restricted && <FrameApprovalChip ko={ko} count={approvalCount} />}
            {!restricted && <FrameClientOpen ko={ko} destinations={destinations} />}
            <SessionLock
              sessionRevision={sessionRevision}
              idleMinutes={settings.idleMinutes}
              ko={ko}
              onRefresh={onRefresh}
              onLockStart={handleLockStart}
            />
            <button type="button" className="rc-icon-btn rc-desktop-tool" onClick={toggleLanguage} aria-label={ko ? "영어로 전환" : "Switch to Korean"} title={ko ? "English" : "한국어"}><IconGlobe size={18} /></button>
            <button type="button" className="rc-icon-btn rc-desktop-tool" onClick={toggleTheme} aria-label={themeLabel} title={themeLabel}>{theme === "dark" ? <IconSun size={18} /> : <IconMoon size={18} />}</button>
            {validDuty && (
              <FrameNotifications
                ko={ko}
                snapshot={snapshot}
                loading={loading}
                error={shellError}
                acking={acking}
                onAck={ackNotifications}
                onRetry={retryShell}
              />
            )}
            {validDuty && (
              <FrameMobileTools
                ko={ko}
                sessionRevision={sessionRevision}
                organization={organization}
                admin={admin}
                approvalCount={approvalCount}
                destinations={destinations}
                snapshot={snapshot}
                loading={loading}
                error={shellError}
                acking={acking}
                theme={theme}
                onTheme={toggleTheme}
                onLanguage={toggleLanguage}
                onRefresh={onRefresh}
                onLogout={onLogout}
                onAck={ackNotifications}
                onRetry={retryShell}
                orgSwitching={orgSwitching}
                onOrgSwitchingChange={setMobileSwitching}
                restricted={restricted}
              />
            )}
            <div ref={profileRef} className="rc-profile">
              <button
                ref={profileBtn}
                type="button"
                className="rc-profile-btn"
                onClick={() => setProfile((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={profile}
                aria-controls={profile ? "rc-profile-menu" : undefined}
                aria-label={ko ? `${session.principal.label} 계정 메뉴` : `${session.principal.label} account menu`}
              >
                <span className="rc-avatar" aria-hidden="true">{initial}</span><span className="rc-profile-name">{session.principal.label}</span><IconChevron size={16} />
              </button>
              {profile && (
                <div id="rc-profile-menu" className="rc-pop" role="menu" aria-label={ko ? "계정 메뉴" : "Account menu"}>
                  <div className="rc-pop-head" role="presentation"><strong>{session.principal.label}</strong><span>{session.principal.role}</span></div>
                  <a href={SETTINGS.href} role="menuitem" onClick={() => { setProfile(false); closeDrawer(true); }}><IconSettings size={16} />{ko ? SETTINGS.ko : SETTINGS.en}</a>
                  <button type="button" role="menuitem" onClick={() => { setProfile(false); onLogout(); }}><IconLogOut size={16} />{ko ? "로그아웃" : "Sign out"}</button>
                </div>
              )}
            </div>
          </div>
        </header>
        <main className="rc-content">
          <div className="rc-viewport" data-empty={empty ? "true" : undefined}>
            {empty ? <div className="rc-empty" data-empty="true"><IconInfo size={22} /><span>{ko ? "표시할 내용이 없습니다." : "Nothing to show yet."}</span></div> : children}
          </div>
        </main>
        <footer className="rc-footer">
          <span className="rc-sync" data-state={footerState} role="status" aria-live="polite" title={syncProblem ?? undefined}>
            {syncProblem && <IconWarn size={14} />}
            {syncProblem ? (
              <>
                <span className="rc-sync-state">{syncProblem}</span>
                <span className="rc-sync-sep" aria-hidden="true">·</span>
                <span className="rc-sync-tail">{ko ? "세션 동기화" : "Session sync"} <time dateTime={synced.valid ? session.syncedAt : undefined} data-invalid={synced.valid ? undefined : "true"}>{synced.label}</time></span>
              </>
            ) : loading ? (
              <span className="rc-sync-tail">{ko ? "동기화 중…" : "Syncing…"} <time dateTime={synced.valid ? session.syncedAt : undefined}>{synced.label}</time></span>
            ) : (
              <span className="rc-sync-tail">{ko ? "동기화" : "Synced"} <time dateTime={synced.valid ? session.syncedAt : undefined} data-invalid={synced.valid ? undefined : "true"}>{synced.label}</time></span>
            )}
          </span>
          <button type="button" className="rc-refresh" onClick={handleRefresh}><IconRefresh size={14} />{ko ? "새로고침" : "Refresh"}</button>
        </footer>
      </div>
    </div>
  );
}
