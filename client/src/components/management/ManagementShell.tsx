import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { ASSIGNMENT_UNAVAILABLE, DEFAULT_PAGE_SIZE, VERSION_SOURCE_UNAVAILABLE,
  clientQuery, isPolicyComparison, matchesAssignmentPage, matchesVersionSourcePage } from "./contracts.ts";
import type {
  Assignment, AssignmentReceipt, AssignmentResult, ClientFilters, ClientPage, DeviceId, DeviceRecord, DeviceRow,
  GroupBrowseFilter, Inventory, InventoryError, InventoryResult,
  InventoryScenario, LiveInventoryRequest, LoadState, LoginState, ManagementSession, ScopeRevision,
} from "./contracts.ts";
import { AssignmentEditor } from "./AssignmentEditor.tsx";
import { AssetLookup } from "./AssetLookup.tsx";
import { AuditExportPanel } from "./AuditExportPanel.tsx";
import { AssignmentReceiptView, matchesReceipt } from "./AssignmentReceiptView.tsx";
import type { ReceiptCheck, ReceiptOperation } from "./AssignmentReceiptView.tsx";
import { DeviceDetail } from "./DeviceDetail.tsx";
import { LoginView } from "./LoginView.tsx";
import { MyLogins } from "./MyLogins.tsx";
import { SupportDashboard } from "./SupportDashboard.tsx";
import { SoftwarePreview } from "./SoftwarePreview.tsx";
import { canOpenSoftwarePreview } from "./softwareProfile.ts";
import { ManagementHome } from "./ManagementHome.tsx";
import { deviceReaderTarget, MemberScopes } from "./MemberScopes.tsx";
import { TeamBookAudit } from "./TeamBookAudit.tsx";
import { OrganizationView } from "./OrganizationView.tsx";
import { OrganizationTrustRollout } from "./TrustRollout.tsx";
import { EnrollmentHoldPanel } from "./EnrollmentHold.tsx";
import { EnrollmentIssueSession } from "./EnrollmentIssueSession.ts";
import { useEnrollmentHold } from "./useEnrollmentHold.ts";
import type { EnrollmentHoldInventory } from "./enrollmentHoldTypes.ts";
import { BulkPreflight } from "./BulkPreflight.tsx";
import { PolicyPreviewPanel } from "./PolicyPreviewPanel.tsx";
import { ReceiptHistory } from "./ReceiptHistory.tsx";
import { ReportControlPanel } from "./ReportControlPanel.tsx";
import { FieldRecoveryPanel } from "./FieldRecoveryPanel.tsx";
import { ReportWatchPanel } from "./ReportWatchPanel.tsx";
import { BatchWatch } from "./BatchWatch.tsx";
import { ReportWatchAudit } from "./ReportWatchAudit.tsx";
import { EnrollmentAudit } from "./EnrollmentAudit.tsx";
import { DeviceApprovalHistory } from "./DeviceApprovalHistory.tsx";
import { ServiceOperations } from "./RelayAlerts.tsx";
import { useRelayIncidentAccessError } from "./RelayIncidents.tsx";
import { SiteReviewQueue } from "./SiteReviewQueue.tsx";
import { GroupHealth } from "./GroupHealth.tsx";
import { FieldRecoveryQueue } from "./FieldRecoveryQueue.tsx";
import { OnboardingQueue } from "./OnboardingQueue.tsx";
import { RetiredInventory } from "./RetiredInventory.tsx";
import { SelectedVersions } from "./SelectedVersions.tsx";
import { TeamBook, teamBookTarget } from "./TeamBook.tsx";
import { invalidateTeamBooks } from "./teamBookInvalidation.ts";
import { WorkspaceLanguage } from "./workspaceLanguage.ts";
import {
  FEATURE_UNAVAILABLE, REPORT_MODE_UNAVAILABLE, matchesFeaturePage, matchesReportModePage,
  policyFilterBlocked, shouldClearAssignmentSelection, shouldClearPolicySelection, shouldClearVersionSourceSelection, validatePolicyPage,
} from "./querySelection.ts";
import { MAX_SELECTION, VERSION_CURSOR_EXPIRED_MESSAGE, VERSION_UNAVAILABLE_MESSAGE, useFleetSelection } from "./useFleetSelection.ts";
import { useLoad } from "./useLoad.ts";
import type { Lang } from "../../lib/i18n.ts";
import "./klic.css";
import "./shell.css";
import "./roleWorkspace.css";

declare const __RETE_MANAGEMENT_PREVIEW__: boolean;
// Preview entry points do not set the live build's compile-time flag.
const previewControls = typeof __RETE_MANAGEMENT_PREVIEW__ === "undefined" || __RETE_MANAGEMENT_PREVIEW__;
const CLIENTS = "#/manage/clients";
const ORGANIZATION = "#/manage/organization";
const LOGIN = "#/manage/login";
const FORBIDDEN: InventoryError = { status: 403, code: "forbidden" };
const LOADING = { kind: "loading" } as const;
const FIRST_PAGE: readonly (string | null)[] = [null];
const DEFAULT_FILTERS: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null,
  sort: { by: "name", direction: "asc" },
};
const formatSyncedAt = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
function readRoute(): string {
  const hash = window.location.hash;
  if (hash === LOGIN || hash === ORGANIZATION || hash === CLIENTS) return hash;
  if (hash.startsWith(CLIENTS + "/")) {
    const segment = hash.slice(CLIENTS.length + 1);
    if (segment && !segment.includes("/")) {
      try {
        return CLIENTS + "/" + encodeURIComponent(decodeURIComponent(segment));
      } catch {
        return CLIENTS;
      }
    }
  }
  return CLIENTS;
}
type ListOrigin = {
  page: string; x: number; y: number; contentX?: number; contentY?: number;
};
type ClientBrowse = { site: string; group: string | null; sessionKey: string; filter?: GroupBrowseFilter };
type Navigation = { route: string; browse: ClientBrowse | null };
function canBrowseSite(account: ManagementSession, site: string, group: string | null): boolean {
  return account.permissions.organization && account.permissions.clients &&
    account.scope.sites.some(option => option.id === site) &&
    (group === null || account.scope.groups.some(option => option.id === group && option.siteId === site));
}

function isUnassignedBrowse(browse: ClientBrowse | null): boolean {
  return browse?.filter !== undefined && "assignmentGap" in browse.filter;
}

function isPolicyBrowse(filter: GroupBrowseFilter | undefined): boolean {
  return filter !== undefined && "policyReport" in filter && isPolicyComparison(filter.policyReport);
}

export function hasProtectedClientBrowseEntry(): boolean {
  const state = typeof window === "undefined" ? undefined : window.history?.state;
  return state?.unassignedBrowse === true || state?.policyBrowse === true;
}

function useRoute() {
  const [navigation, setNavigation] = useState<Navigation>(() => ({
    route: hasProtectedClientBrowseEntry() ? ORGANIZATION : readRoute(),
    browse: null,
  }));
  useLayoutEffect(() => {
    const sync = () => {
      const route = readRoute();
      const openedFromList = history.state?.openedFromList === true;
      const unassignedEntry = history.state?.unassignedBrowse === true;
      const policyEntry = history.state?.policyBrowse === true;
      const matchesEntry = (browse: ClientBrowse | null) =>
        unassignedEntry === isUnassignedBrowse(browse) && policyEntry === isPolicyBrowse(browse?.filter);
      setNavigation(previous => {
        if (route === previous.route && matchesEntry(previous.browse)) return previous;
        // Keep the current list while moving between it and its detail.
        const returning = route === CLIENTS && previous.route.startsWith(CLIENTS + "/");
        const reopening = previous.route === CLIENTS && route.startsWith(CLIENTS + "/") && openedFromList;
        const browse = (returning || reopening) && matchesEntry(previous.browse) ? previous.browse : null;
        return (unassignedEntry || policyEntry) && !browse
          ? { route: ORGANIZATION, browse: null } : { route, browse };
      });
    };
    const scrollRestoration = history.scrollRestoration;
    history.scrollRestoration = "manual";
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    if (window.location.hash !== readRoute()) history.replaceState(null, "", readRoute());
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
      history.scrollRestoration = scrollRestoration;
    };
  }, []);
  useLayoutEffect(() => {
    if (navigation.route === ORGANIZATION && hasProtectedClientBrowseEntry()) {
      history.replaceState(null, "", ORGANIZATION);
    }
  }, [navigation]);
  const go = useCallback((hash: string, replace = false, origin?: ListOrigin, browse?: ClientBrowse) => {
    if (replace) history.replaceState(null, "", hash);
    else if (window.location.hash !== hash) {
      const unassignedBrowse = origin ? history.state?.unassignedBrowse === true : isUnassignedBrowse(browse ?? null);
      const policyBrowse = origin ? history.state?.policyBrowse === true : isPolicyBrowse(browse?.filter);
      history.pushState({ openedFromList: !!origin, origin, unassignedBrowse, policyBrowse }, "", hash);
    } else if (!origin && hasProtectedClientBrowseEntry()) {
      history.replaceState(null, "", hash);
    }
    setNavigation(previous => ({ route: hash, browse: origin ? previous.browse : browse ?? null }));
  }, []);
  return { ...navigation, go };
}
interface ShellActions {
  readonly onSignIn: () => void;
  readonly onLogout: () => void;
}

type LiveInventory = Inventory<LiveInventoryRequest>;
type AccessSession = { session: object; report: (error: InventoryError) => void };

export function reportSessionAccessError(current: AccessSession | null, origin: object, failure: InventoryError) {
  if (current?.session === origin) current.report(failure);
}
type LiveSessionProps = {
  sessionRevision?: string;
  liveSession?: LoadState<ManagementSession>;
  backgroundCheck?: boolean;
  sessionExpiryWarning?: boolean;
  onRefreshSession?: () => void;
  onSessionLost?: () => void;
};

type ManagementShellProps = ShellActions & LiveSessionProps & (
  | { inventory: Inventory; scenario: InventoryScenario; scenarioControls?: ReactNode; blocked?: never }
  | { inventory: LiveInventory; scenario?: undefined; scenarioControls?: never; blocked?: LoginState }
);
export function ManagementShell(props: ManagementShellProps) {
  const navigation = useRoute();
  const { inventory, scenario } = props;
  const boundInventory = useMemo<LiveInventory>(() => scenario === undefined ? inventory : {
    getSession: request => inventory.getSession({ ...request, scenario }),
    listClients: (query, request) => inventory.listClients(query, { ...request, scenario }),
    getDevice: (id, request) => inventory.getDevice(id, { ...request, scenario }),
  }, [inventory, scenario]);
  const identity = scenario ? JSON.stringify([scenario.session, scenario.scope, scenario.scopeRevision]) : "";
  const previousIdentity = useRef(identity);
  useLayoutEffect(() => {
    if (previousIdentity.current !== identity && !navigation.browse && navigation.route.startsWith(CLIENTS + "/")) {
      navigation.go(CLIENTS, true);
    }
    previousIdentity.current = identity;
  }, [identity, navigation.browse, navigation.route, navigation.go]);
  return <ConsoleSession {...props} {...navigation} inventory={boundInventory} identity={identity} />;
}

function envFlag(read: () => boolean): boolean {
  try {
    return read();
  } catch {
    return false;
  }
}
const REDESIGN_ENABLED = envFlag(() =>
  typeof import.meta !== "undefined" && import.meta.env != null && import.meta.env.VITE_RETE_REDESIGN === "1");
type WorkspaceLabels = {
  readonly console: string;
  readonly navAside: string;
  readonly primaryNavAdmin: string;
  readonly primaryNavEmployee: string;
  readonly areasAdmin: string;
  readonly areasEmployee: string;
  readonly clients: string;
  readonly organizationInfo: string;
  readonly organizationContext: string;
  readonly role: string;
  readonly admin: string;
  readonly employee: string;
  readonly noAreas: string;
  readonly workspaceAdmin: string;
  readonly workspaceEmployee: string;
  readonly synced: string;
  readonly refresh: string;
  readonly logout: string;
  readonly scenarios: string;
  readonly testData: string;
  readonly language: string;
  readonly korean: string;
  readonly english: string;
};
const WORKSPACE_TEXT: Record<Lang, WorkspaceLabels> = {
  ko: {
    console: "조직 관리 콘솔",
    navAside: "작업 공간 탐색",
    primaryNavAdmin: "관리 메뉴",
    primaryNavEmployee: "구성원 메뉴",
    areasAdmin: "관리 영역",
    areasEmployee: "내 작업 공간",
    clients: "클라이언트",
    organizationInfo: "조직 정보",
    organizationContext: "현재 조직",
    role: "역할",
    admin: "관리자",
    employee: "구성원",
    noAreas: "허용된 작업 영역이 없습니다.",
    workspaceAdmin: "관리자 작업 공간",
    workspaceEmployee: "구성원 작업 공간",
    synced: "갱신",
    refresh: "새로고침",
    logout: "로그아웃",
    scenarios: "시나리오",
    testData: "시험 데이터",
    language: "언어",
    korean: "한국어",
    english: "English",
  },
  en: {
    console: "Organization Admin",
    navAside: "Workspace navigation",
    primaryNavAdmin: "Admin navigation",
    primaryNavEmployee: "Employee navigation",
    areasAdmin: "Admin areas",
    areasEmployee: "My workspace",
    clients: "Clients",
    organizationInfo: "Organization",
    organizationContext: "Current organization",
    role: "Role",
    admin: "Admin",
    employee: "Employee",
    noAreas: "No work areas are available for this account.",
    workspaceAdmin: "Admin workspace",
    workspaceEmployee: "Employee workspace",
    synced: "Synced",
    refresh: "Refresh",
    logout: "Sign out",
    scenarios: "Scenarios",
    testData: "Test data",
    language: "Language",
    korean: "한국어",
    english: "English",
  },
};

function standaloneLanguage(): Lang {
  const tag = typeof navigator === "undefined" ? undefined : navigator.language;
  return /^ko(?:-|$)/i.test(tag ?? "") ? "ko" : "en";
}
function useStandaloneLanguage(): readonly [Lang, ((next: Lang) => void) | undefined] {
  const [lang, setLang] = useState<Lang>(standaloneLanguage);
  return [lang, setLang];
}
type WorkspaceAreaId = "clients" | "organization";
type WorkspaceArea = {
  readonly id: WorkspaceAreaId;
  readonly href: string;
  readonly testId: string;
  readonly label: string;
  readonly icon: "clients" | "organization";
};

function roleText(labels: WorkspaceLabels, isAdmin: boolean) {
  return {
    role: isAdmin ? "admin" as const : "employee" as const,
    name: isAdmin ? labels.admin : labels.employee,
    workspace: isAdmin ? labels.workspaceAdmin : labels.workspaceEmployee,
    areasHeading: isAdmin ? labels.areasAdmin : labels.areasEmployee,
    navigation: isAdmin ? labels.primaryNavAdmin : labels.primaryNavEmployee,
  };
}
function isWorkspaceAreaCurrent(id: WorkspaceAreaId, route: string): boolean {
  return id === "clients" ? route.startsWith(CLIENTS) : route === ORGANIZATION;
}
function allowedWorkspaceAreas(account: ManagementSession, labels: WorkspaceLabels): WorkspaceArea[] {
  const areas: WorkspaceArea[] = [];
  if (account.permissions.clients) {
    areas.push({ id: "clients", href: CLIENTS, testId: "nav-clients", label: labels.clients, icon: "clients" });
  }
  if (account.permissions.organization) {
    areas.push({ id: "organization", href: ORGANIZATION, testId: "nav-organization",
      label: labels.organizationInfo, icon: "organization" });
  }
  return areas;
}
function formatWorkspaceSyncedAt(value: string, lang: Lang): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(lang === "ko" ? "ko-KR" : "en-US", {
    dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
  }).format(date);
}

function RoleWorkspaceSidebar({ account, route, labels, onNavigate }: {
  account: ManagementSession;
  route: string;
  labels: WorkspaceLabels;
  onNavigate: (hash: string) => void;
}) {
  const isAdmin = account.principal.role === "admin" || (previewControls && account.principal.role === "조직 관리자");
  const text = roleText(labels, isAdmin);
  const areas = allowedWorkspaceAreas(account, labels);
  return (
    <aside className="rete-ws-sidebar" aria-label={labels.navAside} data-testid="workspace-sidebar">
      <div className="rete-ws-brand">
        <img
          className="rete-ws-logo"
          src={new URL("../../../public/icon.svg", import.meta.url).href}
          width="32"
          height="32"
          draggable={false}
          alt=""
          aria-hidden="true"
        />
        <div><strong>Rete</strong><span>{labels.console}</span></div>
      </div>
      <div className="rete-ws-org">
        <span className="rete-ws-org-icon"><Icon type="organization" /></span>
        <div>
          <span className="rete-ws-org-label">{labels.organizationContext}</span>
          <strong>{account.organization.label}</strong>
        </div>
      </div>
      <nav className="rete-ws-nav" aria-label={text.navigation} data-testid="workspace-nav">
        <p className="rete-ws-nav-heading">{text.areasHeading}</p>
        {areas.length === 0
          ? <p className="rete-ws-nav-empty">{labels.noAreas}</p>
          : areas.map(area => (
            <a key={area.id} href={area.href} data-testid={area.testId}
              aria-current={isWorkspaceAreaCurrent(area.id, route) ? "page" : undefined}
              onClick={event => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                onNavigate(area.href);
              }}>
              <Icon type={area.icon} />
              <span>{area.label}</span>
            </a>
          ))}
      </nav>
      <div className="rete-ws-role-card" data-role={text.role} data-testid="workspace-role">
        <span className="rete-ws-role-icon"><Icon type={isAdmin ? "admin" : "employee"} /></span>
        <div className="rete-ws-role-meta">
          <span className="rete-ws-role-label">{labels.role}</span>
          <strong>{text.name}</strong>
          <span className="rete-ws-role-code">{account.principal.role}</span>
        </div>
      </div>
    </aside>
  );
}

function RoleWorkspaceHeader({
  account, route, labels, lang, onLangChange, previewControls, scenarioControls, showScenarios,
  onToggleScenarios, onRefresh, onLogout,
}: {
  account: ManagementSession;
  route: string;
  labels: WorkspaceLabels;
  lang: Lang;
  onLangChange?: (next: Lang) => void;
  previewControls: boolean;
  scenarioControls?: ReactNode;
  showScenarios: boolean;
  onToggleScenarios: () => void;
  onRefresh: () => void;
  onLogout: () => void;
}) {
  const isAdmin = account.principal.role === "admin" || (previewControls && account.principal.role === "조직 관리자");
  const text = roleText(labels, isAdmin);
  const areas = allowedWorkspaceAreas(account, labels);
  const currentArea = areas.find(area => isWorkspaceAreaCurrent(area.id, route));
  return (
    <div className="rete-ws-toolbar" data-testid="workspace-header">
      <div className="rete-ws-heading">
        <span className="rete-ws-eyebrow">
          {text.workspace}
          {currentArea && <>
            <span className="rete-ws-dot" aria-hidden="true">/</span>
            <span>{currentArea.label}</span>
          </>}
        </span>
        <div className="rete-ws-title-row">
          <strong>{account.organization.label}</strong>
          <span className="rete-ws-role-chip" data-role={text.role} data-testid="workspace-role-chip">
            <Icon type={isAdmin ? "admin" : "employee"} />
            {text.name}
          </span>
        </div>
        <span className="rete-ws-principal">
          {account.principal.label} <span aria-hidden="true">·</span> {account.principal.role}
        </span>
      </div>
      <div className="rete-ws-actions">
        <time className="rete-ws-synced" dateTime={account.syncedAt}>
          {labels.synced} {formatWorkspaceSyncedAt(account.syncedAt, lang)} KST
        </time>
        {onLangChange && <div className="rete-ws-lang" role="group" aria-label={labels.language}
          data-testid="workspace-language">
          <button type="button" lang="ko" aria-pressed={lang === "ko"}
            onClick={() => onLangChange("ko")}>{labels.korean}</button>
          <button type="button" lang="en" aria-pressed={lang === "en"}
            onClick={() => onLangChange("en")}>{labels.english}</button>
        </div>}
        {previewControls && scenarioControls && <>
          <span className="rete-ws-badge">{labels.testData}</span>
          <button type="button" className="rete-ws-button" data-testid="scenarios" aria-expanded={showScenarios}
            aria-controls="rete-ms-scenarios" onClick={onToggleScenarios}>
            {labels.scenarios} <span aria-hidden="true">{showScenarios ? "▴" : "▾"}</span>
          </button>
        </>}
        <button type="button" className="rete-ws-button rete-ws-button--accent" data-testid="refresh"
          onClick={onRefresh}><Icon type="refresh" />{labels.refresh}</button>
        <button type="button" className="rete-ws-button rete-ws-button--quiet" data-testid="logout"
          onClick={onLogout}><Icon type="logout" />{labels.logout}</button>
      </div>
    </div>
  );
}

function ConsoleSession({
  inventory, identity, scenarioControls, blocked, liveSession, backgroundCheck, sessionExpiryWarning,
  onRefreshSession, onSessionLost, sessionRevision, onSignIn, onLogout, route, browse, go,
}: ShellActions & LiveSessionProps & ReturnType<typeof useRoute> & {
  inventory: LiveInventory;
  identity: string;
  scenarioControls?: ReactNode;
  blocked?: LoginState;
}) {
  const [workspaceLang, setWorkspaceLang] = useStandaloneLanguage();
  const [myLoginsRefresh, setMyLoginsRefresh] = useState(0);
  const [staleLoginsSession, setStaleLoginsSession] = useState<string | null>(null);
  const [uncertainLoginsSession, setUncertainLoginsSession] = useState<string | null>(null);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [contact, setContact] = useState(false);
  const [accessError, setAccessError] = useState<InventoryError | null>(null);
  const [showScenarios, setShowScenarios] = useState(false);
  const currentAssetAccess = useRef<AccessSession | null>(null);
  const intendedRoute = useRef<string | null>(null);
  const currentBrowse = useRef<{
    account: ManagementSession;
    sessionKey: string;
    canBrowseUnassigned: boolean;
    canBrowsePolicy: boolean;
  } | null>(null);
  const refresh = useCallback(() => {
    setMyLoginsRefresh(version => version + 1);
    currentBrowse.current = null;
    currentAssetAccess.current = null;
    setAccessError(null);
    if (onRefreshSession) onRefreshSession();
    else setRefreshVersion(version => version + 1);
  }, [onRefreshSession]);

  useEffect(() => {
    if (liveSession) return;
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const interval = window.setInterval(refreshWhenVisible, 60_000);
    if (identity) document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [identity, liveSession, refresh]);
  const getSession = useCallback((signal: AbortSignal) => {
    void refreshVersion;
    return inventory.getSession({ signal });
  }, [inventory, refreshVersion]);
  const previousIdentity = useRef(identity);
  useLayoutEffect(() => {
    if (previousIdentity.current !== identity) {
      previousIdentity.current = identity;
      setAccessError(null);
      setContact(false);
    }
  }, [identity]);
  const previewSession = useLoad(identity, liveSession || blocked || accessError ? null : getSession);
  useLayoutEffect(() => {
    if (liveSession?.kind === "ready") setAccessError(null);
  }, [liveSession]);
  const session = liveSession ?? previewSession;
  const error = (previousIdentity.current === identity ? accessError : null) ?? (session.kind === "error" ? session.error : null);
  const unassignedBrowse = isUnassignedBrowse(browse);
  const policyBrowse = isPolicyBrowse(browse?.filter);
  const protectedBrowse = unassignedBrowse || policyBrowse;
  useLayoutEffect(() => {
    if (blocked) return;
    if (error?.status === 401 && route !== LOGIN) {
      intendedRoute.current = protectedBrowse ? ORGANIZATION : route;
      go(LOGIN, true);
    } else if (!error && session.kind === "ready" && route === LOGIN) {
      go(intendedRoute.current ?? CLIENTS, true);
      intendedRoute.current = null;
    }
  }, [blocked, error, session.kind, route, go, protectedBrowse]);
  const loginState: LoginState = blocked ?? (error?.status === 401 ? { kind: "signed-out" }
    : error?.code === "no-membership" ? { kind: "no-membership" }
    : error?.status === 403 ? { kind: "forbidden" }
    : error ? { kind: "error", error }
    : { kind: "checking" });
  const account = !error && session.kind === "ready" ? session.data : null;
  const workspaceAccount = REDESIGN_ENABLED ? account : null;
  const workspaceLabels = WORKSPACE_TEXT[workspaceLang];
  const canAssign = !previewControls && account?.principal.role === "admin" && account.permissions.organization;
  const canCompareGroups = canAssign && !!liveSession;
  const canBrowseUnassigned = canCompareGroups && account?.permissions.clients === true &&
    typeof inventory.assign === "function" && typeof inventory.listClients === "function";
  const canBrowsePolicy = canCompareGroups && account?.permissions.clients === true &&
    typeof inventory.previewPolicy === "function" && typeof inventory.listClients === "function";
  const sessionKey = account
    ? JSON.stringify([identity, account.organization.id, account.principal.id, account.principal.role,
      account.scopeRevision, account.permissions.clients, account.permissions.organization])
    : null;
  const myLoginsSession = sessionRevision && sessionKey ? JSON.stringify([sessionKey, sessionRevision]) : null;
  useLayoutEffect(() => {
    if (myLoginsSession) {
      setStaleLoginsSession(previous => previous === myLoginsSession ? previous : null);
      setUncertainLoginsSession(previous => previous === myLoginsSession ? previous : null);
    }
  }, [myLoginsSession]);
  // Access errors reported by mounted panels are revalidated once per session
  // identity/scope in live mode; background session refreshes keep the same key.
  const lastSessionKey = useRef<string | null>(null);
  const autoSessionLostKey = useRef<string | null>(null);
  const onSessionLostRef = useRef(onSessionLost);
  useLayoutEffect(() => {
    if (sessionKey !== null) lastSessionKey.current = sessionKey;
  }, [sessionKey]);
  useLayoutEffect(() => {
    onSessionLostRef.current = onSessionLost;
    return () => { onSessionLostRef.current = undefined; };
  }, [onSessionLost]);
  useEffect(() => {
    const callback = onSessionLostRef.current;
    if (previewControls || blocked || !accessError || !callback) return;
    if (accessError.status !== 401 && accessError.status !== 403) return;
    const key = lastSessionKey.current ?? identity;
    if (autoSessionLostKey.current === key) return;
    autoSessionLostKey.current = key;
    callback();
  }, [accessError, blocked, identity, onSessionLost]);
  const browseValid = !browse || !!account && browse.sessionKey === sessionKey &&
    canBrowseSite(account, browse.site, browse.group) &&
    (!unassignedBrowse || canBrowseUnassigned && browse.group === null) &&
    (!policyBrowse || canBrowsePolicy);
  useLayoutEffect(() => {
    if (blocked || !browse || browseValid || error?.status === 401) return;
    go(error && !protectedBrowse ? route : ORGANIZATION, true);
  }, [blocked, browse, browseValid, error, go, route, protectedBrowse]);
  const previousScope = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!account) return;
    if (!browse && previousScope.current !== null && previousScope.current !== account.scopeRevision &&
      route.startsWith(CLIENTS + "/")) go(CLIENTS, true);
    previousScope.current = account.scopeRevision;
  }, [account, browse, route, go]);
  const organizationRoute = route === ORGANIZATION;
  const checking = !!blocked || session.kind !== "ready" || session.refreshing;
  const retainedHoldRevision = liveSession?.kind === "ready" && "sessionRevision" in liveSession &&
    typeof liveSession.sessionRevision === "string" ? liveSession.sessionRevision : undefined;
  const holdRevision = sessionRevision ?? retainedHoldRevision;
  const holdSessionKey = canAssign && liveSession?.kind === "ready" && sessionKey && holdRevision
    ? JSON.stringify([sessionKey, holdRevision]) : null;
  const holdEnabled = !checking && !!sessionRevision;
  const enrollmentHold = useEnrollmentHold({
    inventory: inventory as LiveInventory & EnrollmentHoldInventory,
    sessionKey: holdSessionKey, sessionRevision: holdRevision,
    scopeRevision: account?.scopeRevision,
    enabled: holdEnabled,
    active: holdEnabled && organizationRoute,
    onAccessError: setAccessError,
  });
  const mountPanels = !previewControls && (!checking || backgroundCheck);
  const mountAdminPanels = mountPanels && account?.principal.role === "admin";
  const showFieldQueue = mountAdminPanels && liveSession &&
    account?.fieldRecoveryQueueSupported === true && !!inventory.listFieldRecovery;
  // Suspend callbacks during revalidation, but only retire them on a blocking reset.
  const blocking = backgroundCheck ? undefined : blocked;
  const browseSession = useMemo(() => (
    account && sessionKey !== null && !blocking &&
      account.permissions.organization && account.permissions.clients
      ? { account, sessionKey, canBrowseUnassigned, canBrowsePolicy }
      : null
  ), [account, sessionKey, blocking, refreshVersion, inventory, canBrowseUnassigned, canBrowsePolicy]);
  useLayoutEffect(() => {
    currentBrowse.current = checking ? null : browseSession;
    return () => { currentBrowse.current = null; };
  }, [browseSession, checking]);
  const onBrowseClients = browseSession && !checking
    ? (site: string, group: string | null, filter?: GroupBrowseFilter) => {
      const current = currentBrowse.current;
      if (current === browseSession && window.location.hash === ORGANIZATION &&
          canBrowseSite(current.account, site, group) &&
          (!isPolicyBrowse(filter) || current.canBrowsePolicy) &&
          (!(filter && "assignmentGap" in filter) || current.canBrowseUnassigned && group === null)) {
        go(CLIENTS, false, undefined, { site, group, sessionKey: current.sessionKey, filter });
      }
    }
    : undefined;
  const onClientAccessError = useCallback((failure: InventoryError) => {
    if (browse && failure.status === 403) {
      go(ORGANIZATION, true);
      refresh();
    } else {
      setAccessError(failure);
    }
  }, [browse, go, refresh]);
  // Collection errors can arrive after leaving the list, while this session is still active.
  const accessSession = useMemo(() => ({}), [sessionKey, blocking, inventory]);
  const currentAccess = useRef<AccessSession | null>(null);
  useLayoutEffect(() => {
    currentAccess.current = blocked || sessionKey === null ? null : { session: accessSession, report: onClientAccessError };
    return () => { currentAccess.current = null; };
  }, [accessSession, blocked, onClientAccessError, sessionKey]);
  const onSelectionAccessError = useCallback((failure: InventoryError) => {
    reportSessionAccessError(currentAccess.current, accessSession, failure);
  }, [accessSession]);
  const onRelayIncidentAccessError = useRelayIncidentAccessError(accessSession, !!blocked, !!backgroundCheck, onSelectionAccessError);
  // The same account can sign in again without changing accessSession.
  const rolloutSession = useMemo(() => ({}), [accessSession, holdRevision]);
  const onRolloutAccessError = useRelayIncidentAccessError(
    rolloutSession, !!blocked, !!backgroundCheck || (!blocked && checking), onSelectionAccessError,
  );
  const assetAccessSession = useMemo(() => ({}), [account, accessSession, refreshVersion]);
  useLayoutEffect(() => {
    currentAssetAccess.current = checking || !account
      ? null : { session: assetAccessSession, report: onSelectionAccessError };
    return () => { currentAssetAccess.current = null; };
  }, [account, assetAccessSession, checking, onSelectionAccessError, session]);
  const onAssetAccessError = useCallback((failure: InventoryError) => {
    reportSessionAccessError(currentAssetAccess.current, assetAccessSession, failure);
  }, [assetAccessSession]);
  const logout = () => {
    if (liveSession) {
      onLogout();
      return;
    }
    currentBrowse.current = null;
    currentAccess.current = null;
    currentAssetAccess.current = null;
    intendedRoute.current = null;
    setAccessError({ status: 401, code: "unauthenticated" });
    go(LOGIN, true);
    onLogout();
  };
  const login = (state: LoginState) => <>
    <LoginView state={state} onSignIn={onSignIn} onRetry={blocked ? onLogout : refresh}
      onContactAdmin={() => setContact(true)} />
    {contact && <p className="rete-ms-contact" role="status">소속 조직 관리자에게 콘솔 접근 권한을 요청하세요.</p>}
  </>;

  const concealed = !!liveSession && (!!blocked || (liveSession.kind === "ready" && liveSession.refreshing));
  return <WorkspaceLanguage.Provider value={workspaceAccount ? workspaceLang : null}>
    {concealed && <div className="rete-ms">
      <main className="rete-ms-main" style={{ gridColumn: "1 / -1" }}>{login(loginState)}</main>
    </div>}
    <div className={workspaceAccount ? "rete-ms rete-ms--role-workspace" : "rete-ms"} hidden={concealed}
      inert={concealed} lang={workspaceAccount ? workspaceLang : undefined}
      style={concealed ? { display: "none" } : undefined}>
      {workspaceAccount ? (
        <RoleWorkspaceSidebar account={workspaceAccount} route={route} labels={workspaceLabels} onNavigate={go} />
      ) : (
        <aside className="rete-ms-sidebar" aria-label="콘솔 탐색">
          <div className="rete-ms-brand">
            <svg viewBox="0 0 40 40" width="38" height="38" aria-hidden="true">
              <rect className="rete-ms-brand-mark" width="40" height="40" rx="10" />
              <path d="M12 28V12h13l4 6-8 4 7 6M12 12l9 10-9 6" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinejoin="round" />
              <path d="M12 12h.01M25 12h.01M29 18h.01M21 22h.01M12 28h.01M28 28h.01" stroke="currentColor" strokeWidth="4.5" strokeLinecap="round" />
            </svg>
            <div><strong>Rete</strong><span>조직 관리 콘솔</span></div>
          </div>
          {account && <div className="rete-ms-workspace">
            <span className="rete-ms-org-icon"><Icon type="organization" /></span>
            <div><span>현재 조직</span><strong>{account.organization.label}</strong></div>
          </div>}
          <nav className="rete-ms-nav" aria-label="관리 메뉴">
            {account?.permissions.clients && <a href={CLIENTS} data-testid="nav-clients"
              onClick={event => {
                if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                event.preventDefault();
                go(CLIENTS);
              }}
              aria-current={route.startsWith(CLIENTS) ? "page" : undefined}><Icon type="clients" />클라이언트</a>}
            {account?.permissions.organization && <a href={ORGANIZATION} data-testid="nav-organization"
              aria-current={organizationRoute ? "page" : undefined}><Icon type="organization" />조직 정보</a>}
          </nav>
        </aside>
      )}
      <div className="rete-ms-body">
        <header className="rete-ms-controls">
          {workspaceAccount ? (
            <RoleWorkspaceHeader
              account={workspaceAccount}
              route={route}
              labels={workspaceLabels}
              lang={workspaceLang}
              onLangChange={setWorkspaceLang}
              previewControls={previewControls}
              scenarioControls={scenarioControls}
              showScenarios={showScenarios}
              onToggleScenarios={() => setShowScenarios(open => !open)}
              onRefresh={blocked ? onLogout : refresh}
              onLogout={logout}
            />
          ) : (
            <div className="rete-ms-toolbar">
              <div className="rete-ms-context">
                <strong>{account?.organization.label ?? "조직 관리 콘솔"}</strong>
                {account && <span>{account.principal.label} <span aria-hidden="true">·</span> {account.principal.role}</span>}
              </div>
              <div className="rete-ms-actions">
                {account && <time dateTime={account.syncedAt}>갱신 {formatSyncedAt.format(new Date(account.syncedAt))} KST</time>}
                {previewControls && scenarioControls && <>
                  <span className="rete-ms-badge">시험 데이터</span>
                  <button type="button" data-testid="scenarios" aria-expanded={showScenarios}
                    aria-controls="rete-ms-scenarios" onClick={() => setShowScenarios(open => !open)}>
                    시나리오 <span aria-hidden="true">{showScenarios ? "▴" : "▾"}</span>
                  </button>
                </>}
                <button type="button" data-testid="refresh" onClick={blocked ? onLogout : refresh}><Icon type="refresh" />새로고침</button>
                {account && <button type="button" data-testid="logout" onClick={logout}>로그아웃</button>}
              </div>
            </div>
          )}
          {!previewControls && liveSession && account && !checking && route !== LOGIN &&
            sessionRevision && myLoginsSession && inventory.myLogins &&
            <MyLogins key={JSON.stringify([myLoginsSession, myLoginsRefresh])}
              read={inventory.myLogins} scopeRevision={account.scopeRevision} sessionRevision={sessionRevision}
              needsRead={staleLoginsSession === myLoginsSession}
              uncertain={uncertainLoginsSession === myLoginsSession}
              onRevokeStart={() => setUncertainLoginsSession(myLoginsSession)}
              onRead={() => {
                setStaleLoginsSession(null);
                setUncertainLoginsSession(null);
              }}
              onStale={() => {
                setStaleLoginsSession(myLoginsSession);
                setUncertainLoginsSession(null);
                refresh();
              }}
              onAccessError={onSelectionAccessError} />}
          {liveSession && account && !checking && route !== LOGIN && sessionExpiryWarning &&
            (organizationRoute ? account.permissions.organization : account.permissions.clients) &&
            <p className="rete-ms-session-expiry" data-testid="session-expiry" role="status">
              로그인이 5분 이내에 만료됩니다. 편집 중인 내용을 저장하세요.
            </p>}
          {previewControls && scenarioControls && <section id="rete-ms-scenarios" className="rete-ms-scenarios"
            aria-label="시험 시나리오" hidden={!showScenarios}>{scenarioControls}</section>}
        </header>
        <main className="rete-ms-main" aria-label="조직 관리">
          {!previewControls && liveSession && !checking && !backgroundCheck && browseValid && route === CLIENTS &&
            SoftwarePreview && sessionKey && account && sessionRevision && canOpenSoftwarePreview(account, sessionRevision) &&
            <SoftwarePreview key={JSON.stringify([sessionKey, sessionRevision, myLoginsRefresh])}
              sessionRevision={sessionRevision} scopeRevision={account.scopeRevision}
              onAccessError={onSelectionAccessError} onRefresh={refresh} />}
          {canAssign && liveSession && !checking && !backgroundCheck && browseValid && route === CLIENTS && account &&
            sessionRevision && myLoginsSession && "supportPreviewSupported" in account && account.supportPreviewSupported === true &&
            <SupportDashboard key={myLoginsSession + ":" + myLoginsRefresh} sessionRevision={sessionRevision} scopeRevision={account.scopeRevision} />}
          {!account || route === LOGIN ? !concealed && login(loginState) : organizationRoute
            ? concealed && !backgroundCheck ? null : account.permissions.organization
              ? <OrganizationView key={liveSession ? sessionKey : undefined} organization={{ kind: "ready", data: account,
                refreshing: session.kind === "ready" && session.refreshing }} onRetry={refresh}
                onBrowseClients={onBrowseClients} trustRollout={<>
                  <OrganizationTrustRollout inventory={inventory} account={account}
                    sessionKey={sessionKey} sessionRevision={sessionRevision} liveSession={liveSession}
                    checking={checking} onAccessError={onRolloutAccessError} />
                  {enrollmentHold.available && <EnrollmentHoldPanel key={holdSessionKey} {...enrollmentHold} />}
                </>}
                assetLookup={mountAdminPanels && inventory.getAssetLookup && (
                    <AssetLookup key={JSON.stringify(["AssetLookup", sessionKey, refreshVersion])}
                      inventory={inventory} session={account} onAccessError={onAssetAccessError} />
                  )}
                memberScopes={mountAdminPanels && (inventory.listMemberScopes || (liveSession && inventory.listTeamBookAudit)) && <>
                  {inventory.listMemberScopes && <MemberScopes key={JSON.stringify(["MemberScopes", sessionKey, refreshVersion])}
                    inventory={inventory} session={account} onAccessError={onSelectionAccessError} />}
                  {liveSession && inventory.listTeamBookAudit &&
                    <TeamBookAudit key={JSON.stringify(["TeamBookAudit", sessionKey, refreshVersion])}
                      inventory={inventory} session={account} onAccessError={onSelectionAccessError} />}
                </>}
                groupHealth={mountAdminPanels && inventory.getGroupHealth && (
                  <GroupHealth key={JSON.stringify(["GroupHealth", sessionKey, refreshVersion])}
                    inventory={inventory} session={account} onAccessError={onSelectionAccessError}
                    onBrowseClients={onBrowseClients} canBrowseUnassigned={canBrowseUnassigned}
                    canBrowsePolicy={canBrowsePolicy}
                    canCompareGroups={canCompareGroups} />
                )}
                receiptHistory={mountAdminPanels && inventory.listReceipts && inventory.getReceipt && <ReceiptHistory
                  key={JSON.stringify(["ReceiptHistory", sessionKey, refreshVersion])} inventory={inventory}
                  scopeRevision={account.scopeRevision} onAccessError={onSelectionAccessError} />}
                onboardingQueue={mountAdminPanels && (inventory.listOnboarding || showFieldQueue) && <>
                  {inventory.listOnboarding && <EnrollmentIssueSession.Provider
                    value={{ revision: checking ? undefined : sessionRevision, onAccessError: onRolloutAccessError }}>
                    <OnboardingQueue key={JSON.stringify(["OnboardingQueue", sessionKey, refreshVersion, holdSessionKey, enrollmentHold.queueVersion])}
                      inventory={inventory} session={account} onAccessError={onSelectionAccessError}
                      onAssetAccessError={onAssetAccessError} />
                  </EnrollmentIssueSession.Provider>}
                  {showFieldQueue && <FieldRecoveryQueue key={JSON.stringify(["FieldRecoveryQueue", sessionKey, refreshVersion])}
                      inventory={inventory} session={account} onAccessError={onSelectionAccessError}
                      onBrowseClients={onBrowseClients} checking={checking} />}
                </>}
                enrollmentAudit={mountAdminPanels && account.enrollmentAuditSupported === true && inventory.listEnrollmentAudit && (
                  <EnrollmentAudit key={JSON.stringify(["EnrollmentAudit", sessionKey, refreshVersion])}
                    inventory={inventory} session={account} onAccessError={onSelectionAccessError} />
                )}
                serviceAuditSummary={mountAdminPanels && (inventory.getServiceAuditSummary || inventory.getRelayAlerts || inventory.getRelayIncidents || inventory.getRelayNotices) && (
                  <ServiceOperations sessionKey={sessionKey} refreshVersion={refreshVersion}
                    inventory={inventory} session={account} onAccessError={onSelectionAccessError} onRelayIncidentAccessError={onRelayIncidentAccessError} />
                )}
                siteReviewQueue={mountAdminPanels && inventory.getSiteReviewQueue && inventory.getSiteReview && inventory.reviewSite && (
                  <SiteReviewQueue key={JSON.stringify(["SiteReviewQueue", sessionKey, refreshVersion])}
                    inventory={inventory} session={account} onAccessError={onSelectionAccessError}
                    onBrowseClients={onBrowseClients} checking={checking} />
                )}
                retiredInventory={mountAdminPanels && (
                    <RetiredInventory key={JSON.stringify(["RetiredInventory", sessionKey])} inventory={inventory} session={account}
                      enableShareAudit={!!liveSession} onAccessError={onSelectionAccessError} />
                  )} />
              : login({ kind: "forbidden" })
            : !browseValid ? login({ kind: "checking" }) : account.permissions.clients
              ? <ClientWorkspace key={JSON.stringify([sessionKey, browse !== null])}
                account={account} inventory={inventory} sessionRefresh={liveSession} sessionRevision={sessionRevision}
                route={route} go={go}
                browse={browse}
                checking={checking}
                onRefreshSession={refresh}
                canAssign={canAssign}
                onAccessError={onClientAccessError} onSelectionAccessError={onSelectionAccessError}
                onAssetAccessError={onAssetAccessError} />
              : login({ kind: "forbidden" })}
        </main>
      </div>
    </div>
  </WorkspaceLanguage.Provider>;
}

type PendingReceipt = ReceiptOperation & { responseLost: boolean };

export function resolveReceiptCheck(
  operation: PendingReceipt, result: InventoryResult<AssignmentReceipt> | null,
): { check: ReceiptCheck; reload: boolean } {
  if (!result?.ok || !matchesReceipt(operation, result.data)) {
    return { check: { kind: "unconfirmed" }, reload: false };
  }
  return { check: { kind: "ready", receipt: result.data }, reload: operation.responseLost };
}

// Focus only lands on content that is connected, enabled and not concealed by
// any hidden/inert ancestor (the portal wrapper may be hidden without any prop
// changing inside this tree).
function canFocusElement(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  if (element.matches(":disabled") || element.getAttribute("aria-disabled") === "true") return false;
  if (element.closest("[hidden], [inert]")) return false;
  const view = element.ownerDocument.defaultView;
  if (view) {
    const own = view.getComputedStyle(element);
    if (own.display === "none" || own.visibility === "hidden" || own.visibility === "collapse") return false;
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (view.getComputedStyle(ancestor).display === "none") return false;
    }
  }
  const root = element.ownerDocument.documentElement;
  // Layout-less environments report no rects for any element; elsewhere require one.
  return root.getClientRects().length === 0 || element.getClientRects().length > 0;
}

function ClientWorkspace({
  account, inventory, route, go, browse, checking, sessionRefresh, sessionRevision,
  onAccessError, onSelectionAccessError, onAssetAccessError, onRefreshSession, canAssign,
}: Pick<ReturnType<typeof useRoute>, "route" | "go"> & {
  account: ManagementSession;
  inventory: LiveInventory;
  browse: ClientBrowse | null;
  checking: boolean;
  sessionRefresh?: LoadState<ManagementSession>;
  sessionRevision?: string;
  canAssign: boolean;
  onRefreshSession: () => void;
  onAccessError: (error: InventoryError) => void;
  onSelectionAccessError: (error: InventoryError) => void;
  onAssetAccessError: (error: InventoryError) => void;
}) {
  const id = route.startsWith(CLIENTS + "/") ? decodeURIComponent(route.slice(CLIENTS.length + 1)) : null;
  const [filters, setFilters] = useState<ClientFilters>(() => {
    if (!browse) return DEFAULT_FILTERS;
    const scoped = { ...DEFAULT_FILTERS, site: browse.site, group: browse.group };
    const filter = browse.filter;
    if (!filter) return scoped;
    if ("feature" in filter) return { ...scoped, feature: filter.feature, featureStatus: filter.featureStatus };
    if ("policyReport" in filter) return { ...scoped, policyReport: filter.policyReport, assignmentGap: filter.assignmentGap };
    if ("assignmentGap" in filter) return { ...scoped, assignmentGap: filter.assignmentGap };
    if (filter.reportMode === "suspended") return { ...scoped, reportMode: filter.reportMode };
    return {
      ...scoped,
      status: filter.status,
      ...(filter.reportMode === "accepting" ? { reportMode: filter.reportMode } : {}),
    };
  });
  const policyAvailable = canAssign && !!inventory.previewPolicy;
  const policyComparison = isPolicyComparison(filters.policyReport);
  const policyBlocked = policyFilterBlocked(filters, policyAvailable);
  const assignmentGapAvailable = canAssign && !!inventory.assign;
  const assignmentGapBlocked = !assignmentGapAvailable && filters.assignmentGap != null;
  const [cursors, setCursors] = useState(FIRST_PAGE);
  const [pageVersion, setPageVersion] = useState(0);
  const [detailVersion, setDetailVersion] = useState(0);
  const [invalidatedPolicyDetail, setInvalidatedPolicyDetail] = useState<DeviceRecord | null>(null);
  const [saveState, setSaveState] = useState<AssignmentResult | "saving" | null>(null);
  const saving = useRef<object | null>(null);
  const [receiptCheck, setReceiptCheck] = useState<(PendingReceipt & { check: ReceiptCheck }) | null>(null);
  const receiptRequest = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    setReceiptCheck(null);
    setSaveState(null);
    return () => {
      saving.current = null;
      receiptRequest.current?.abort();
      receiptRequest.current = null;
    };
  }, [route, inventory, canAssign]);
  const heading = useRef<HTMLElement | null>(null);
  const rows = useRef(new Map<DeviceId, HTMLElement>());
  const origin = useRef<(ListOrigin & { id: DeviceId }) | null>(null);
  const wasOpen = useRef(false);
  const pendingRestore = useRef(false);
  const pendingToken = useRef<string | null>(null);
  const restoreAccess = useRef<string | null>(null);
  const accessContext = JSON.stringify([
    account.principal.id, account.principal.role,
    account.permissions.clients, account.permissions.organization, canAssign,
  ]);
  const cursor = cursors.at(-1) ?? null;
  const pageKey = JSON.stringify([filters, cursor]);
  // Keep identity and filters out of history. Each mounted list page owns its own token.
  const pageToken = useMemo(() => crypto.getRandomValues(new Uint32Array(4)).join("-"), [pageKey]);
  const scoped = useCallback((signal: AbortSignal): { scopeRevision: ScopeRevision; signal: AbortSignal } => ({
    scopeRevision: account.scopeRevision, signal,
  }), [account.scopeRevision]);
  const listClients = useCallback(async (signal: AbortSignal) => {
    void pageVersion;
    void sessionRefresh;
    const request = scoped(signal);
    const result = await inventory.listClients(clientQuery(filters, cursor, DEFAULT_PAGE_SIZE), request);
    if (!result.ok || result.data.scopeRevision !== request.scopeRevision) return result;
    if (!matchesVersionSourcePage(filters, result.data)) return VERSION_SOURCE_UNAVAILABLE;
    const policyResult = validatePolicyPage(filters, result);
    if (!policyResult.ok) return policyResult;
    if (!matchesAssignmentPage(filters, result.data)) return ASSIGNMENT_UNAVAILABLE;
    if (!matchesReportModePage(filters, result.data)) return REPORT_MODE_UNAVAILABLE;
    return matchesFeaturePage(filters, result.data) ? result : FEATURE_UNAVAILABLE;
  }, [inventory, filters, cursor, scoped, pageVersion, sessionRefresh]);
  const getDetail = useCallback(async (signal: AbortSignal): Promise<InventoryResult<DeviceRecord>> => {
    void detailVersion;
    void sessionRefresh;
    if (id === null) return { ok: false, error: { status: 404, code: "not-found" } };
    const request = scoped(signal);
    const result = await inventory.getDevice(id, {
      ...request,
      ...(policyAvailable && { includePolicy: true, includePolicyHistory: true }),
      ...(canAssign && {
        includeDesktopHistory: true, includeReportCertificate: true, includePreflightHistory: true,
        includeFieldReturn: true, includeFirstReceipt: true,
      }),
    });
    if (!result.ok) return result;
    return result.data.scopeRevision === account.scopeRevision
      ? { ok: true, data: { ...result.data.device } }
      : { ok: false, error: FORBIDDEN };
  }, [id, inventory, scoped, account.scopeRevision, detailVersion, policyAvailable, canAssign, sessionRefresh]);
  const pageResult = useLoad<ClientPage>(pageKey, policyBlocked || assignmentGapBlocked ? null : listClients, checking);
  const detail = useLoad<DeviceRecord>(id ?? "", id === null ? null : getDetail, checking);
  let displayedDetail = detail;
  if (detail.kind === "ready") {
    const hidePolicy = (detail.data.policyEvidence !== undefined || detail.data.policyHistory !== undefined) &&
      (!policyAvailable || detail.refreshing || detail.data === invalidatedPolicyDetail);
    const hideDesktopHistory = detail.data.desktopHistory !== undefined && (!canAssign || detail.refreshing);
    const hidePreflightHistory = detail.data.preflightHistory !== undefined && (!canAssign || detail.refreshing);
    const hideFieldReturn = detail.data.fieldReturn !== undefined && (!canAssign || detail.refreshing);
    const hideReportCertificate = detail.data.reportCertificate !== undefined && (!canAssign || detail.refreshing);
    const hideFirstReceipt = detail.data.firstReceipt !== undefined && (!canAssign || detail.refreshing);
    if (hidePolicy || hideDesktopHistory || hidePreflightHistory || hideReportCertificate || hideFieldReturn || hideFirstReceipt) {
      const data = { ...detail.data };
      if (hidePolicy) {
        delete data.policyEvidence;
        delete data.policyHistory;
      }
      if (hideDesktopHistory) delete data.desktopHistory;
      if (hidePreflightHistory) delete data.preflightHistory;
      if (hideFieldReturn) delete data.fieldReturn;
      if (hideReportCertificate) delete data.reportCertificate;
      if (hideFirstReceipt) delete data.firstReceipt;
      displayedDetail = { ...detail, data };
    }
  }
  const mismatch = pageResult.kind === "ready" && pageResult.data.scopeRevision !== account.scopeRevision;
  const page = mismatch ? LOADING : pageResult;
  const settledPage = page.kind === "ready" && !page.refreshing ? page.data : null;
  const items = page.kind === "ready" ? page.data.items : [];
  const resetVersionFilter = useCallback(() => {
    setFilters(previous => ({ ...previous, versionState: null }));
    setCursors(FIRST_PAGE);
  }, []);
  const { selected, collecting, message, cancel, clear, toggle, collect, pending } =
    useFleetSelection(inventory, filters, scoped, onSelectionAccessError, resetVersionFilter,
      policyAvailable && !checking ? settledPage ?? undefined : undefined);
  const selectedSet = new Set(selected.map(row => row.id));
  const selectedIds = items.filter(row => selectedSet.has(row.id)).map(row => row.id);
  useLayoutEffect(() => {
    cancel();
  }, [cancel, id, inventory, pageKey]);

  useLayoutEffect(() => {
    if (!policyBlocked) return;
    setFilters(previous => ({
      ...previous,
      ...(previous.policyReport != null && { policyReport: null }),
      ...(previous.desktopChange != null && { desktopChange: null }),
      ...(previous.preflightChange != null && { preflightChange: null }),
      ...(previous.certificateState != null && { certificateState: null }),
    }));
    setCursors(FIRST_PAGE);
    clear();
  }, [policyBlocked, clear]);

  useLayoutEffect(() => {
    if (!assignmentGapBlocked) return;
    setFilters(previous => ({ ...previous, assignmentGap: null }));
    setCursors(FIRST_PAGE);
    clear();
  }, [assignmentGapBlocked, clear]);

  useLayoutEffect(() => {
    if (mismatch) {
      if (policyComparison || filters.assignmentGap != null || filters.versionSource != null ||
        filters.desktopChange != null || filters.preflightChange != null || filters.certificateState != null) clear();
      onAccessError(FORBIDDEN);
      return;
    }
    for (const state of [pageResult, detail]) {
      if (state.kind === "error" && (state.error.status === 401 || state.error.status === 403)) {
        if (shouldClearAssignmentSelection(filters, state.error) || shouldClearPolicySelection(filters, state.error) ||
          shouldClearVersionSourceSelection(filters, state.error)) clear();
        onAccessError(state.error);
        return;
      }
    }
    const versionFiltered = filters.versionState != null;
    if (versionFiltered && (
      (pageResult.kind === "ready" && !pageResult.refreshing && pageResult.data.versionCounts === undefined) ||
      (pageResult.kind === "error" && pageResult.error.code === "invalid-query")
    )) {
      resetVersionFilter();
      clear(VERSION_UNAVAILABLE_MESSAGE);
      return;
    }
    const clearOnError = pageResult.kind === "error" && (
      shouldClearAssignmentSelection(filters, pageResult.error) ||
      shouldClearPolicySelection(filters, pageResult.error) ||
      shouldClearVersionSourceSelection(filters, pageResult.error) ||
      filters.feature != null || filters.reportMode != null
    );
    if (pageResult.kind === "error" && pageResult.error.code === "cursor-expired") {
      if (versionFiltered) clear(VERSION_CURSOR_EXPIRED_MESSAGE);
      else if (clearOnError) clear();
      if (cursor !== null) {
        cancel();
        setCursors(FIRST_PAGE);
      }
    } else if (clearOnError) {
      clear();
    }
  }, [mismatch, pageResult, detail, cursor, filters, policyComparison, onAccessError, cancel, clear, resetVersionFilter]);

  const registerHeading = useCallback((element: HTMLElement | null) => { heading.current = element; }, []);
  useLayoutEffect(() => {
    if (browse) heading.current?.focus();
  }, [browse]);
  const registerRow = useCallback((deviceId: DeviceId, element: HTMLElement | null) => {
    if (element) rows.current.set(deviceId, element);
    else rows.current.delete(deviceId);
  }, []);
  useLayoutEffect(() => {
    let observer: MutationObserver | null = null;
    function stopObserving() {
      observer?.disconnect();
      observer = null;
    }
    function clearPending() {
      pendingRestore.current = false;
      pendingToken.current = null;
      restoreAccess.current = null;
      origin.current = null;
      stopObserving();
    }
    type RestoreTarget =
      | { element: HTMLElement; row: HTMLElement; origin: ListOrigin & { id: DeviceId } }
      | { element: HTMLElement; row: null; origin: null };
    function findTarget(): RestoreTarget | null {
      const previous = origin.current;
      if (previous && previous.page === pageToken && items.some(item => item.id === previous.id)) {
        const candidate = rows.current.get(previous.id);
        if (candidate?.isConnected) return { element: candidate, row: candidate, origin: previous };
      }
      const fallback = heading.current;
      if (fallback?.isConnected) return { element: fallback, row: null, origin: null };
      return null;
    }
    function observe(target: HTMLElement) {
      stopObserving();
      const Observer = typeof MutationObserver === "undefined" ? undefined : MutationObserver;
      if (!Observer) return;
      observer = new Observer(() => { attempt(); });
      const root = target.ownerDocument.documentElement;
      for (let node: Element | null = target; node; node = node.parentElement) {
        observer.observe(node, {
          attributes: true,
          attributeFilter: ["hidden", "inert", "style", "class", "aria-hidden", "disabled"],
        });
        if (node === root) break;
      }
    }
    function attempt() {
      if (!pendingRestore.current) {
        stopObserving();
        return;
      }
      const target = findTarget();
      if (!target) {
        stopObserving();
        return;
      }
      if (!canFocusElement(target.element)) {
        observe(target.element);
        return;
      }
      pendingRestore.current = false;
      pendingToken.current = null;
      restoreAccess.current = null;
      origin.current = null;
      stopObserving();
      if (target.row) {
        const current = target.origin;
        const content = target.row.closest<HTMLElement>(".rc-content");
        if (content && current.contentX !== undefined && current.contentY !== undefined) {
          content.scrollTo({ left: current.contentX, top: current.contentY, behavior: "instant" });
        } else {
          window.scrollTo(current.x, current.y);
        }
        target.row.focus({ preventScroll: true });
        const rect = target.row.getBoundingClientRect();
        const controls = target.row.closest(".rete-ms-body")?.querySelector(".rete-ms-controls");
        const offset = controls?.getBoundingClientRect().height ?? 0;
        if (content) {
          const visible = content.getBoundingClientRect();
          if (rect.top < visible.top || rect.bottom > visible.bottom) {
            content.scrollTo({
              top: content.scrollTop + rect.top - visible.top - 8,
              behavior: "instant",
            });
          }
        } else if (rect.top < offset || rect.bottom > window.innerHeight) {
          window.scrollTo({
            top: window.scrollY + rect.top - offset - 8,
            behavior: "instant",
          });
        }
      } else {
        target.element.focus();
      }
    }
    if (id !== null) {
      stopObserving();
      pendingRestore.current = false;
      pendingToken.current = null;
      if (!wasOpen.current) restoreAccess.current = accessContext;
      wasOpen.current = true;
      const saved = history.state?.origin;
      origin.current = saved && saved.page === pageToken &&
        typeof saved.x === "number" && Number.isFinite(saved.x) &&
        typeof saved.y === "number" && Number.isFinite(saved.y) ? {
        id, page: pageToken, x: saved.x, y: saved.y,
        ...(Number.isFinite(saved.contentX) && Number.isFinite(saved.contentY)
          ? { contentX: saved.contentX, contentY: saved.contentY } : {}),
      } : null;
      return stopObserving;
    }
    if (wasOpen.current) {
      pendingRestore.current = true;
      pendingToken.current = pageToken;
      if (restoreAccess.current === null) restoreAccess.current = accessContext;
      wasOpen.current = false;
    }
    if (!pendingRestore.current) return stopObserving;
    if (restoreAccess.current !== null && restoreAccess.current !== accessContext) {
      clearPending();
      return stopObserving;
    }
    if (pendingToken.current !== null && pendingToken.current !== pageToken) {
      clearPending();
      return stopObserving;
    }
    if (mismatch) {
      clearPending();
      return stopObserving;
    }
    if (page.kind === "error") {
      clearPending();
      return stopObserving;
    }
    if (page.kind !== "ready" || page.refreshing) return stopObserving;
    attempt();
    return stopObserving;
  }, [id, page, pageToken, mismatch, accessContext]);

  const changeFilters = (next: ClientFilters) => {
    setFilters(next);
    setCursors(FIRST_PAGE);
    clear();
  };
  useLayoutEffect(() => {
    if (filters.group !== null && !account.scope.groups.some(group => group.id === filters.group)) {
      setFilters(previous => ({ ...previous, group: null }));
      setCursors(FIRST_PAGE);
      clear();
    }
  }, [account.scope.groups, clear, filters]);

  const discardReceipt = () => {
    receiptRequest.current?.abort();
    receiptRequest.current = null;
    setReceiptCheck(null);
  };
  const reloadAssignments = () => {
    setCursors(FIRST_PAGE);
    clear();
    setPageVersion(version => version + 1);
    setDetailVersion(version => version + 1);
    onRefreshSession();
  };
  const checkingTargets = checking || (id === null
    ? !settledPage
    : detail.kind !== "ready" || detail.refreshing);
  const save = async (assignment: Assignment, bulk: boolean) => {
    if (!canAssign || !inventory.assign || checkingTargets || saving.current || (bulk && pending.current)) return;
    const operation: ReceiptOperation | null = inventory.getReceipt ? {
      operationId: crypto.randomUUID(),
      targetIds: assignment.targets.map(target => target.id),
    } : null;
    const saveRequest = {};
    saving.current = saveRequest;
    discardReceipt();
    setSaveState("saving");
    let result: AssignmentResult;
    try {
      result = operation
        ? await inventory.assign(assignment, account.scopeRevision, operation.operationId)
        : await inventory.assign(assignment, account.scopeRevision);
    } catch {
      result = { status: 503 };
    }
    if ("updated" in result) invalidateTeamBooks();
    if (saving.current !== saveRequest) return;
    saving.current = null;
    if ("status" in result && (result.status === 401 || result.status === 403)) {
      onAccessError(result.status === 401 ? { status: 401, code: "unauthenticated" } : FORBIDDEN);
      return;
    }
    setSaveState(result);
    if (operation && ("updated" in result || result.status === 503)) {
      setReceiptCheck({ ...operation, responseLost: "status" in result, check: { kind: "available" } });
    }
    if ("updated" in result) reloadAssignments();
  };
  const checkReceipt = async () => {
    if (!canAssign || checking || !inventory.getReceipt || !receiptCheck ||
      receiptCheck.check.kind === "ready" || saving.current || receiptRequest.current) return;
    const controller = new AbortController();
    receiptRequest.current = controller;
    setReceiptCheck({ ...receiptCheck, check: { kind: "checking" } });
    let result: InventoryResult<AssignmentReceipt> | null;
    try {
      result = await inventory.getReceipt(receiptCheck.operationId, scoped(controller.signal));
    } catch {
      result = null;
    }
    if (controller.signal.aborted) return;
    receiptRequest.current = null;
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      setReceiptCheck(null);
      onAccessError(result.error);
      return;
    }
    const { check, reload } = resolveReceiptCheck(receiptCheck, result);
    setReceiptCheck({ ...receiptCheck, check });
    if (reload) {
      invalidateTeamBooks();
      setSaveState(null);
      reloadAssignments();
    }
  };
  const receipt = canAssign && !checking && receiptCheck
    ? <AssignmentReceiptView check={receiptCheck.check} onCheck={checkReceipt} />
    : null;
  const saveError = saveState && saveState !== "saving" && "status" in saveState ? saveState.status : null;
  const feedback = saveState === "saving" ? <p role="status">분류를 저장하는 중입니다.</p>
    : saveError !== null ? <div role="alert">
      <p>{saveError === 409 ? "다른 변경이 먼저 저장되었습니다."
        : saveError === 400 ? "입력값 또는 대상이 올바르지 않습니다."
        : saveError === 404 ? "편집 대상을 찾을 수 없습니다."
        : "저장 결과를 확인하지 못했습니다."} 다시 조회한 뒤 현재 값을 확인하세요.</p>
      <button className="rm-assignment-button" type="button"
        onClick={() => {
          if (saveError === 503) discardReceipt();
          setSaveState(null);
          reloadAssignments();
        }}>다시 조회</button>
    </div> : saveState && "updated" in saveState
      ? <p role="status">{saveState.updated ? `${saveState.updated}대의 분류를 저장했습니다.` : "변경된 분류가 없습니다."}</p>
      : null;
  const editing = canAssign && inventory.assign && saveError === null && saveState !== "saving";
  const mixedSites = selected.some(row => row.site.id !== selected[0]?.site.id);
  const preflightAvailable = canAssign && account.bulkPreflightSupported === true && !!inventory.previewPreflight;
  const batchWatchAvailable = canAssign && account.batchWatchSupported === true &&
    !!inventory.startWatchBatch && !!inventory.getWatchBatch;
  const selectionAvailable = assignmentGapAvailable || policyAvailable || preflightAvailable || batchWatchAvailable;
  const total = page.kind === "ready" ? page.data.total : 0;
  const canToggleSelection = (!policyComparison && filters.certificateState == null && filters.preflightChange == null) ||
    (policyAvailable && !checkingTargets);
  const selection = {
    ids: selectedIds,
    totalSelected: selected.length,
    onToggle: (deviceId: DeviceId) => {
      if (canToggleSelection) {
        toggle(items.filter(row => row.id === deviceId));
      }
    },
    onTogglePage: () => {
      if (canToggleSelection) toggle(items);
    },
    onSelectAll: selectionAvailable ? () => {
      if (id === null && !checkingTargets && !saving.current && total > 0 && total <= MAX_SELECTION) void collect();
    } : undefined,
    onClear: () => clear(),
    onCancel: () => cancel("검색 결과 선택을 취소했습니다."),
    collecting,
    message,
  };
  const editor = (targets: readonly DeviceRow[], bulk: boolean) => {
    if (!editing || !targets.length) return null;
    const versions = targets.map(row => [row.id, row.editVersion] as const)
      .sort(([a], [b]) => a.localeCompare(b));
    return <AssignmentEditor key={JSON.stringify([bulk ? pageKey : id, versions])}
      rows={targets} bulk={bulk} checking={checkingTargets || (bulk && collecting)}
      onSave={assignment => save(assignment, bulk)}
      groupImpact={inventory.previewGroupImpact ? { inventory, scopeRevision: account.scopeRevision,
        includeTeamShares: canAssign && account.teamBookSupported === true,
        onAccessError: onSelectionAccessError } : undefined} />;
  };
  const detailEditor = id !== null && detail.kind === "ready" && detail.data.editVersion
    ? editor([detail.data], false) : null;
  const reportChecking = checking || (detail.kind === "ready" && detail.refreshing);
  const auditDevice = canAssign && sessionRefresh && sessionRevision && !reportChecking &&
    account.deviceAuditExportSupported === true && detail.kind === "ready" && detail.data.id === id &&
    detail.data !== invalidatedPolicyDetail &&
    account.scope.sites.some(site => site.id === detail.data.site.id) ? detail.data : null;
  const auditGeneration = auditDevice?.enrollment?.generation;
  const control = canAssign && detail.kind === "ready" ? detail.data.reportControl : undefined;
  const deviceReaders = useMemo(() => {
    if (!canAssign || reportChecking || !inventory.listMemberScopes || detail.kind !== "ready") return undefined;
    const target = deviceReaderTarget(id, detail.data, account);
    return target ? { target, onRefreshDetail: () => setDetailVersion(version => version + 1) } : undefined;
  }, [canAssign, reportChecking, inventory, detail, id, account]);
  const reportWatch = control && control.id === id && detail.kind === "ready" &&
    detail.data.reportWatchSupported === true && inventory.reportWatch && (
    <ReportWatchPanel key={JSON.stringify(["ReportWatchPanel", id, control.generation, control.revision])}
      control={control} inventory={inventory} scopeRevision={account.scopeRevision}
      onAccessError={onSelectionAccessError} onReload={() => setDetailVersion(version => version + 1)} />
  );
  const reportControl = control && control.id === id && inventory.controlReport && detail.kind === "ready" && (
    <ReportControlPanel key={JSON.stringify(["ReportControlPanel", control.id, control.generation, control.revision, detailVersion])}
      control={control} inventory={inventory} scopeRevision={account.scopeRevision} actorId={account.principal.id}
      onAccessError={onSelectionAccessError}
      onSubmit={() => setInvalidatedPolicyDetail(detail.data)}
      onReload={() => {
        setDetailVersion(version => version + 1);
        setPageVersion(version => version + 1);
      }} />
  );
  const fieldRecovery = !reportChecking && control?.suspended && control.id === id &&
    detail.kind === "ready" && detail.data.id === id && detail.data !== invalidatedPolicyDetail &&
    account.fieldRecoverySupported === true && inventory.fieldRecovery && (
    <FieldRecoveryPanel key={JSON.stringify(["FieldRecoveryPanel", id, control.generation, control.revision, detailVersion, sessionRevision])}
      control={control} inventory={inventory} scopeRevision={account.scopeRevision} actorId={account.principal.id}
      onAccessError={onSelectionAccessError} onReload={() => setDetailVersion(version => version + 1)} />
  );
  const reportWatchAudit = control && control.id === id &&
    account.reportWatchAuditSupported === true && inventory.listReportWatchAudit && (
    <ReportWatchAudit key={JSON.stringify(["ReportWatchAudit", id, control.generation, control.revision])}
      control={control} inventory={inventory} scopeRevision={account.scopeRevision}
      onAccessError={onSelectionAccessError} onReload={() => setDetailVersion(version => version + 1)} />
  );
  const nextCursor = page.kind === "ready" ? page.data.nextCursor : null;
  const canReview = canAssign && !checking && id === null && !!inventory.getSiteReview && !!inventory.reviewSite;
  const teamBook = !previewControls && sessionRefresh && (id === null || canAssign) && (
    <TeamBook key={JSON.stringify([id, id === null ? [pageKey, pageVersion] : detailVersion])}
      inventory={inventory} session={account} id={id} detail={detail} checking={checking}
      onAccessError={onSelectionAccessError} onReaderAccessError={onAssetAccessError} />
  );
  const shareAuditTarget = id !== null && sessionRefresh && canAssign && !reportChecking &&
    account.teamBookSupported === true && inventory.teamBook && inventory.listTeamBookAudit
    ? teamBookTarget(id, detail, account) : null;
  return <>
    <div inert={id !== null}>
      {id === null && teamBook}
      {batchWatchAvailable && <div hidden={id !== null}><BatchWatch
        rows={selected} inventory={inventory} scopeRevision={account.scopeRevision}
        checking={checking || id !== null} checkingTargets={checkingTargets || collecting || saveState === "saving"}
        onAccessError={onSelectionAccessError} /></div>}
      <ManagementHome
        filters={filters} scope={account.scope} page={page} policyAvailable={policyAvailable}
        assignmentGapAvailable={assignmentGapAvailable}
        siteReview={canReview ? {
          inventory, scopeRevision: account.scopeRevision, onAccessError: onSelectionAccessError,
        } : undefined}
        assignmentReceipt={id === null ? receipt : null}
        assignmentEditor={id === null && <>{feedback}{editor(selected, true)}
          {canAssign && <SelectedVersions rows={selected}
            configured={page.kind === "ready" && page.data.versionCounts !== undefined} />}
          {canAssign && inventory.assign && selected.length > 100 && <p>최대 100대까지 일괄 편집할 수 있습니다.</p>}
          {canAssign && inventory.assign && mixedSites && <p>같은 사업장의 기기만 일괄 편집할 수 있습니다.</p>}
          {preflightAvailable && !collecting && saveState !== "saving" && <div hidden={checkingTargets}
            inert={checkingTargets}><BulkPreflight
            key={JSON.stringify([account.scopeRevision, selected.map(row => [row.id, row.editVersion])])}
            rows={selected} inventory={inventory} scopeRevision={account.scopeRevision}
            onAccessError={onSelectionAccessError}
            onStale={() => {
              clear("선택한 기기 정보가 변경되었습니다. 조회가 끝나면 기기를 다시 선택해 주세요.");
              setCursors(FIRST_PAGE);
              setPageVersion(version => version + 1);
            }} /></div>}
          {policyAvailable && !collecting && <div hidden={checkingTargets} inert={checkingTargets}><PolicyPreviewPanel
            key={JSON.stringify(selected.map(row => [row.id, row.editVersion, row.name, row.site, row.group]))}
            rows={selected} inventory={inventory} scopeRevision={account.scopeRevision}
            onAccessError={onSelectionAccessError}
            onStale={() => {
              clear("기기 정보가 변경되었습니다. 조회가 끝나면 기기를 다시 선택해 주세요.");
              setCursors(FIRST_PAGE);
              setPageVersion(version => version + 1);
              onRefreshSession();
            }} /></div>}</>}
        pagination={{
          number: cursors.length,
          hasPrevious: cursors.length > 1,
          onPrevious: () => {
            if (cursors.length <= 1) return;
            cancel();
            setCursors(cursors.slice(0, -1));
          },
          onNext: () => {
            if (nextCursor === null) return;
            cancel();
            setCursors([...cursors, nextCursor]);
          },
        }}
        selection={selection}
        activeDeviceId={id}
        onFiltersChange={changeFilters} onResetFilters={() => changeFilters(DEFAULT_FILTERS)}
        onOpenDevice={deviceId => {
          cancel();
          const content = rows.current.get(deviceId)?.closest<HTMLElement>(".rc-content");
          const origin: ListOrigin = { page: pageToken, x: window.scrollX, y: window.scrollY };
          if (content) {
            origin.contentX = content.scrollLeft;
            origin.contentY = content.scrollTop;
          }
          go(CLIENTS + "/" + encodeURIComponent(deviceId), false, origin);
        }}
        onRetry={() => setPageVersion(version => version + 1)}
        onRegisterHeading={registerHeading} onRegisterRow={registerRow}
      />
    </div>
    {id !== null && <DetailOverlay key={id} id={id} detail={displayedDetail} assignmentEditor={<>{feedback}{detailEditor}</>}
      canComparePreflight={preflightAvailable && !checking}
      assignmentReceipt={receipt} reportControl={<div hidden={reportChecking} inert={reportChecking}>
        {auditDevice && auditGeneration !== undefined && Number.isSafeInteger(auditGeneration) && auditGeneration > 0 &&
          <AuditExportPanel key={JSON.stringify([sessionRevision, auditDevice.id, auditDevice.site.id,
            auditDevice.group?.id, auditGeneration, detailVersion])} id={auditDevice.id} generation={auditGeneration}
            route={route} scopeRevision={account.scopeRevision} onAccessError={onSelectionAccessError} />}
        {teamBook}
        {shareAuditTarget && <TeamBookAudit key={JSON.stringify([shareAuditTarget, detailVersion, sessionRevision])}
          fixedDevice={{ id: shareAuditTarget.device, generation: shareAuditTarget.generation }}
          inventory={inventory} session={account} onAccessError={onSelectionAccessError} />}
        {reportControl}{fieldRecovery}{reportWatch}{reportWatchAudit}
        {deviceReaders && <MemberScopes key={JSON.stringify(Object.values(deviceReaders.target))}
          inventory={inventory} session={account} onAccessError={onSelectionAccessError} deviceReaders={deviceReaders} />}
        <DeviceApprovalHistory id={id} detail={detail} checking={reportChecking}
          inventory={inventory} session={account} onAccessError={onSelectionAccessError} />
      </div>}
      onRetry={() => setDetailVersion(version => version + 1)}
      onClose={() => {
        if (history.state?.openedFromList) history.back();
        else go(CLIENTS, true);
      }}
    />}
  </>;
}

function DetailOverlay({ id, detail, assignmentEditor, assignmentReceipt, reportControl, canComparePreflight, onRetry, onClose }: {
  id: DeviceId;
  detail: LoadState<DeviceRecord>;
  assignmentEditor?: ReactNode;
  assignmentReceipt?: ReactNode;
  reportControl?: ReactNode;
  canComparePreflight: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const modal = useRef<HTMLDialogElement | null>(null);
  const heading = useRef<HTMLElement | null>(null);
  const [compact, setCompact] = useState(() => matchMedia("(max-width: 720px)").matches);
  useLayoutEffect(() => {
    const element = modal.current;
    if (!element) return;
    const content = element.closest<HTMLElement>(".rc-content");
    const controls = content ? null : element.closest(".rete-ms-body")?.querySelector(".rete-ms-controls");
    const align = () => {
      const top = content
        ? content.getBoundingClientRect().top
        : controls?.getBoundingClientRect().bottom ?? 0;
      element.style.top = Math.max(0, top) + "px";
    };
    const resize = new ResizeObserver(align);
    if (content) resize.observe(content);
    else if (controls) resize.observe(controls);
    window.addEventListener("resize", align);
    window.addEventListener("scroll", align);
    align();
    element.show();
    heading.current?.focus({ preventScroll: true });
    const body = document.body;
    const overflow = body.style.overflow;
    body.style.overflow = "hidden";
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", align);
      window.removeEventListener("scroll", align);
      element.close();
      body.style.overflow = overflow;
    };
  }, []);
  useEffect(() => {
    const media = matchMedia("(max-width: 720px)");
    const sync = () => setCompact(media.matches);
    media.addEventListener("change", sync);
    sync();
    return () => media.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && !event.defaultPrevented && !modal.current?.closest("[inert]")) {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [onClose]);
  const registerHeading = useCallback((element: HTMLElement | null) => {
    heading.current = element;
    if (modal.current?.open && (document.activeElement === modal.current ||
      !modal.current.contains(document.activeElement))) element?.focus();
  }, []);
  return (
    <dialog ref={modal} className="rete-ms-detail" aria-label="클라이언트 상세">
      <div className="rete-ms-detail-content">
        <DeviceDetail id={id} detail={detail} assignmentEditor={assignmentEditor} assignmentReceipt={assignmentReceipt}
          layout={compact ? "page" : "panel"} canComparePreflight={canComparePreflight}
          onRetry={onRetry} onClose={onClose} onRegisterHeading={registerHeading} />
        {reportControl}
      </div>
    </dialog>
  );
}

function Icon({ type }: { type: "organization" | "clients" | "refresh" | "logout" | "admin" | "employee" }) {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {type === "organization" && <path d="M4 21h16M6 21V4h9v17m0-12h3v12M9 8h3m-3 4h3m-3 4h3" />}
    {type === "clients" && <path d="M4 5h16v11H4zM8 20h8m-4-4v4" />}
    {type === "refresh" && <path d="M20 7v5h-5M4 17v-5h5m-5 0a8 8 0 0 1 14-5l2 5M4 12l2 5a8 8 0 0 0 14-5" />}
    {type === "logout" && <path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 17l5-5-5-5M15 12H4" />}
    {type === "admin" && <path d="M12 3l7 3v5.2c0 4.4-2.8 7.9-7 9.8-4.2-1.9-7-5.4-7-9.8V6l7-3zM9.2 12l2 2 3.6-3.8" />}
    {type === "employee" && <path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20c.6-3.3 3.2-5 7-5s6.4 1.7 7 5" />}
  </svg>;
}
