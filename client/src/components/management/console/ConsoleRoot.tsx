import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  canControlReports, dutyLabel, workspaceDuty,
} from "../../../../management/workspace/duties.ts";
import type {
  Inventory, LiveInventoryRequest, LoadState, LoginState, ManagementSession,
} from "../contracts.ts";
import { ManagementShell } from "../ManagementShell.tsx";
import { Monitoring } from "../workspace/Monitoring.tsx";
import { SupportTickets } from "../workspace/SupportTickets.tsx";
import { TeamDirectory } from "../workspace/TeamDirectory.tsx";
import { LiveRooms } from "../../LiveRooms.tsx";
import { ConsoleApiProvider } from "./consoleApi.tsx";
import { ConsoleFrame } from "./ConsoleFrame.tsx";
import { ConsoleAppearance } from "./ConsoleAppearance.tsx";
import { browserKorean, CONSOLE_LANGUAGE_KEY } from "./FrameTools.tsx";
import { Fleet, type FleetContext } from "./Fleet.tsx";
import { Operations } from "./Operations.tsx";
import {
  EmployeeDesk, canAccessRoute, dutyRoleLabel, dutyTimeLimitLabel, dutyUntilMillis, isDutyExpired,
  parseSessionDuty, restrictedDevicesMode,
} from "./EmployeeDesk.tsx";
import "./root.css";

type AdminRoute =
  | "groups" | "members" | "audit" | "analytics" | "modules" | "terminal" | "approval" | "webhooks";

type ConsoleRoute =
  | "devices" | "monitoring" | "teams" | "support" | "rooms" | "settings" | "clients" | "organization"
  | AdminRoute;

type ResolvedRoute = ConsoleRoute | "forbidden";

const ADMIN_ROUTES: readonly AdminRoute[] = [
  "groups", "members", "audit", "analytics", "modules", "terminal", "approval", "webhooks",
];

function isAdminRoute(route: ResolvedRoute): route is AdminRoute {
  return (ADMIN_ROUTES as readonly ResolvedRoute[]).includes(route);
}

export type ConsoleRootProps = {
  readonly session: ManagementSession;
  readonly liveSession: LoadState<ManagementSession>;
  readonly inventory: Inventory<LiveInventoryRequest>;
  readonly sessionRevision?: string;
  readonly sessionExpiryWarning?: boolean;
  readonly blocked?: LoginState;
  readonly onSignIn: () => void;
  readonly onLogout: () => void;
  readonly onRefresh: () => void;
  readonly onSessionLost?: () => void;
};

const ROUTES: Readonly<Record<ConsoleRoute, string>> = {
  devices: "#/console/devices",
  monitoring: "#/console/monitoring",
  teams: "#/console/teams",
  support: "#/console/support",
  rooms: "#/console/rooms",
  settings: "#/console/settings",
  clients: "#/manage/clients",
  organization: "#/manage/organization",
  groups: "#/console/groups",
  members: "#/console/members",
  audit: "#/console/audit",
  analytics: "#/console/analytics",
  modules: "#/console/modules",
  terminal: "#/console/terminal",
  approval: "#/console/approval",
  webhooks: "#/console/webhooks",
};

const STYLES = `
.rc-route-host {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  height: 100%;
}
.rc-route-host > .rete-ms-session-expiry {
  flex: none;
}
.rc-route-host__body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}
.rc-route-host__body > * {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}
.rc-page {
  min-height: 0;
  min-width: 0;
  overflow: auto;
  padding: 20px 24px 32px;
}
.rc-page--flush {
  padding: 0;
}
.rc-route-host__body > .rc-legacy {
  flex: 1 0 auto;
  min-height: 100%;
}
.rc-page.rc-legacy {
  min-height: 100%;
  overflow: visible;
}
.rc-legacy .rete-ms {
  display: block;
  min-height: 100%;
  grid-template-columns: minmax(0, 1fr);
}
.rc-legacy .rete-ms .rete-ms-sidebar,
.rc-legacy .rete-ms .rete-ws-sidebar {
  display: none;
}
.rc-legacy .rete-ms .rete-ms-toolbar,
.rc-legacy .rete-ms .rete-ws-toolbar {
  display: none;
}
.rc-legacy .rete-ms-body {
  min-width: 0;
}
.rc-legacy .rete-ms-controls {
  position: static;
  top: auto;
  z-index: auto;
  max-height: none;
  background: transparent;
}
.rc-legacy .rete-ms-controls:empty {
  display: none;
}
.rc-page:empty {
  display: flex;
  align-items: center;
  justify-content: center;
}
.rc-route-unavailable {
  display: none;
}
.rc-page:empty + .rc-route-unavailable {
  display: block;
  margin: 0;
  color: var(--rp-muted);
  font-size: 12.5px;
  text-align: center;
}
.rc-settings {
  display: grid;
  gap: 14px;
  align-content: start;
  max-width: 960px;
}
.rc-settings__head h1 {
  margin: 0;
  color: var(--rp-text);
  font-size: 20px;
  font-weight: 680;
  letter-spacing: -0.02em;
  line-height: 1.3;
}
.rc-settings__head p {
  margin: 4px 0 0;
  color: var(--rp-muted);
  font-size: 12px;
}
.rc-settings__grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 12px;
}
.rc-settings__grid .rc-card--wide {
  grid-column: 1 / -1;
}
.rc-card {
  padding: 14px 16px;
  border: 1px solid var(--rp-line);
  border-radius: var(--rp-radius);
  background: var(--rp-panel);
  box-shadow: var(--rp-inset);
}
.rc-card h2 {
  margin: 0 0 10px;
  color: var(--rp-text);
  font-size: 12px;
  font-weight: 650;
}
.rc-facts {
  display: grid;
  gap: 8px;
  margin: 0;
}
.rc-facts > div {
  display: grid;
  grid-template-columns: minmax(90px, 120px) minmax(0, 1fr);
  gap: 8px;
  align-items: start;
}
.rc-facts dt {
  color: var(--rp-muted);
  font-size: 11px;
  line-height: 1.5;
}
.rc-facts dd {
  margin: 0;
  min-width: 0;
  color: var(--rp-text);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.rc-list {
  display: grid;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.rc-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  color: var(--rp-text-2);
  font-size: 12px;
}
.rc-tag {
  display: inline-flex;
  padding: 1px 6px;
  border: 1px solid var(--rp-line);
  border-radius: 4px;
  background: var(--rp-panel-raised);
  color: var(--rp-muted);
  font-size: 10.5px;
}
.rc-expired-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}
.rc-expired-actions button {
  padding: 6px 12px;
  border: 1px solid var(--rp-line);
  border-radius: 6px;
  background: var(--rp-panel-raised);
  color: var(--rp-text);
  font-size: 12px;
  cursor: pointer;
}
.rc-expired-actions button:hover {
  background: var(--rp-panel);
}
`;

function normalizeHash(hash: string): string {
  const withoutQuery = hash.split("?")[0] ?? hash;
  const path = withoutQuery.replace(/\/+$/, "");
  return path === "#" || path === "" ? "/" : path;
}

function routeFromHash(hash: string): ConsoleRoute {
  const path = normalizeHash(hash);
  if (path === ROUTES.devices) return "devices";
  if (path === ROUTES.monitoring) return "monitoring";
  if (path === ROUTES.teams) return "teams";
  if (path === ROUTES.support) return "support";
  if (path === ROUTES.rooms) return "rooms";
  if (path === ROUTES.settings) return "settings";
  if (path === ROUTES.organization) return "organization";
  if (path === ROUTES.groups) return "groups";
  if (path === ROUTES.members) return "members";
  if (path === ROUTES.audit) return "audit";
  if (path === ROUTES.analytics) return "analytics";
  if (path === ROUTES.modules) return "modules";
  if (path === ROUTES.terminal) return "terminal";
  if (path === ROUTES.approval) return "approval";
  if (path === ROUTES.webhooks) return "webhooks";
  if (path === "#/manage/login") return "clients";
  if (path === ROUTES.clients || path.startsWith(`${ROUTES.clients}/`)) return "clients";
  return "devices";
}

function routeFromHashFor(hash: string, restricted: boolean): ResolvedRoute {
  if (restricted) {
    const path = normalizeHash(hash);
    if (path === "#/manage" || path.startsWith("#/manage/")) return "forbidden";
  }
  return routeFromHash(hash);
}

function initialKorean(): boolean {
  try {
    const stored = localStorage.getItem(CONSOLE_LANGUAGE_KEY);
    if (stored === "ko") return true;
    if (stored === "en") return false;
  } catch {
    // storage unavailable
  }
  return browserKorean();
}

function rememberLanguage(ko: boolean): void {
  try {
    localStorage.setItem(CONSOLE_LANGUAGE_KEY, ko ? "ko" : "en");
  } catch {
    // storage unavailable
  }
}

function formatSyncedAt(value: string, ko: boolean): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
      dateStyle: "short", timeStyle: "medium",
    }).format(date);
  } catch {
    return value;
  }
}

function RoutePage({
  route, empty, children,
}: {
  readonly route: ConsoleRoute;
  readonly empty?: string;
  readonly children: ReactNode;
}) {
  return (
    <>
      <div className="rc-page" data-route={route} data-empty={empty ?? ""}>
        {children}
      </div>
      {empty && <h2 className="rc-route-unavailable">{empty}</h2>}
    </>
  );
}

function ForbiddenPage({ ko, restricted = false, expired = false, onRefresh, onLogout }: {
  readonly ko: boolean;
  readonly restricted?: boolean;
  readonly expired?: boolean;
  readonly onRefresh?: () => void;
  readonly onLogout?: () => void;
}) {
  return (
    <div className="rc-page" data-route="forbidden" data-expired={expired ? "true" : undefined}>
      <div className="rc-settings" data-testid="console-forbidden">
        <header className="rc-settings__head">
          <h1>
            {expired
              ? (ko ? "세션이 만료되었습니다" : "Session expired")
              : (ko ? "접근 권한이 없습니다" : "Access denied")}
          </h1>
          <p>
            {expired
              ? (ko
                ? "배정된 이용 기간이 만료되었습니다. 새로고침하거나 로그아웃하세요."
                : "Your assigned access period has expired. Refresh or sign out.")
              : restricted
                ? (ko
                  ? "이 화면은 현재 배정된 프로필에서 사용할 수 없습니다."
                  : "This view is not available for your current assigned profile.")
                : (ko
                  ? "이 화면은 조직 관리자 권한이 필요합니다."
                  : "This view requires organization administrator access.")}
          </p>
        </header>
        {expired && (onRefresh || onLogout) && (
          <div className="rc-expired-actions">
            {onRefresh && (
              <button type="button" data-testid="console-expired-refresh" onClick={onRefresh}>
                {ko ? "새로고침" : "Refresh"}
              </button>
            )}
            {onLogout && (
              <button type="button" data-testid="console-expired-logout" onClick={onLogout}>
                {ko ? "로그아웃" : "Sign out"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function SettingsPage({
  session, ko, admin, blocked,
}: {
  readonly session: ManagementSession;
  readonly ko: boolean;
  readonly admin: boolean;
  readonly blocked?: LoginState;
}) {
  const dutyState = parseSessionDuty(session);
  const restrictedDuty = dutyState.kind === "restricted" ? dutyState.duty : null;
  const restrictedMode = dutyState.kind !== "none";
  const duty = workspaceDuty(session);
  const none = ko ? "없음" : "None";
  const yesNo = (value: boolean) => (ko ? (value ? "예" : "아니요") : (value ? "Yes" : "No"));
  const dutyValue = restrictedDuty !== null
    ? dutyRoleLabel(restrictedDuty.role, ko)
    : dutyState.kind === "invalid"
      ? (ko ? "확인할 수 없는 업무" : "Unrecognized duty")
      : duty === "admin"
        ? (ko ? dutyLabel(duty) : "Organization admin")
        : duty === "roster"
          ? (ko ? dutyLabel(duty) : "Roster manager")
          : duty === "devices"
            ? (ko ? dutyLabel(duty) : "Device reader")
            : none;
  const reportControl = restrictedMode ? false : canControlReports(session);
  const sites = session.scope.sites;
  const groups = session.scope.groups;
  const systems = session.scope.os;
  return (
    <div className="rc-page" data-route="settings" data-testid="console-settings">
      <div className="rc-settings">
        <ConsoleAppearance session={session} ko={ko} admin={admin} blocked={blocked} />
        <details className="rc-settings-more" open>
          <summary>{ko ? "역할 · 권한 정보" : "Role and permission details"}</summary>
          <header className="rc-settings__head">
            <h1>{ko ? "설정" : "Settings"}</h1>
            <p>
              {ko
                ? "현재 조직 계정의 세션 범위와 역할 정보입니다."
                : "Session scope and role information for the current organization account."}
            </p>
          </header>
          <div className="rc-settings__grid">
          <section className="rc-card" aria-labelledby="rc-settings-org">
            <h2 id="rc-settings-org">{ko ? "조직" : "Organization"}</h2>
            <dl className="rc-facts">
              <div><dt>{ko ? "이름" : "Name"}</dt><dd>{session.organization.label}</dd></div>
              <div><dt>{ko ? "조직 ID" : "Organization ID"}</dt><dd>{session.organization.id}</dd></div>
              <div>
                <dt>{ko ? "동기화 시각" : "Synced at"}</dt>
                <dd><time dateTime={session.syncedAt}>{formatSyncedAt(session.syncedAt, ko)}</time></dd>
              </div>
            </dl>
          </section>
          <section className="rc-card" aria-labelledby="rc-settings-account">
            <h2 id="rc-settings-account">{ko ? "계정" : "Account"}</h2>
            <dl className="rc-facts">
              <div><dt>{ko ? "이름" : "Name"}</dt><dd>{session.principal.label}</dd></div>
              <div><dt>{ko ? "계정 ID" : "Account ID"}</dt><dd>{session.principal.id}</dd></div>
              <div><dt>{ko ? "역할" : "Role"}</dt><dd>{session.principal.role}</dd></div>
              <div><dt>{ko ? "업무" : "Duty"}</dt><dd>{dutyValue}</dd></div>
              {restrictedDuty !== null && (
                <>
                  <div>
                    <dt>{ko ? "권한 부여" : "Grants"}</dt>
                    <dd>
                      {restrictedDuty.grants.length === 0 ? none : (
                        <ul className="rc-list">
                          {restrictedDuty.grants.map((grant, index) => (
                            <li key={`${grant}:${index}`}><span className="rc-tag">{grant}</span></li>
                          ))}
                        </ul>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>{ko ? "만료" : "Expiry"}</dt>
                    <dd>{dutyTimeLimitLabel(restrictedDuty, ko)}</dd>
                  </div>
                  <div>
                    <dt>{ko ? "권한 해제" : "Revocation"}</dt>
                    <dd>
                      {restrictedDuty.pendingRevocation
                        ? (ko ? "대기 중" : "Pending")
                        : (ko ? "대기 중 아님" : "Not pending")}
                    </dd>
                  </div>
                </>
              )}
            </dl>
          </section>
          <section className="rc-card" aria-labelledby="rc-settings-permissions">
            <h2 id="rc-settings-permissions">{ko ? "권한" : "Permissions"}</h2>
            <dl className="rc-facts">
              <div>
                <dt>{ko ? "클라이언트" : "Clients"}</dt>
                <dd>{yesNo(session.permissions.clients)}</dd>
              </div>
              <div>
                <dt>{ko ? "조직" : "Organization"}</dt>
                <dd>{yesNo(session.permissions.organization)}</dd>
              </div>
              <div>
                <dt>{ko ? "보고 제어" : "Report control"}</dt>
                <dd>{yesNo(reportControl)}</dd>
              </div>
            </dl>
          </section>
          <section className="rc-card rc-card--wide" aria-labelledby="rc-settings-options">
            <h2 id="rc-settings-options">{ko ? "범위 옵션" : "Scope options"}</h2>
            <dl className="rc-facts">
              <div>
                <dt>{ko ? `사업장 (${sites.length})` : `Sites (${sites.length})`}</dt>
                <dd>
                  {sites.length === 0 ? none : (
                    <ul className="rc-list">
                      {sites.map(site => (
                        <li key={site.id}>{site.label} <span className="rc-tag">{site.id}</span></li>
                      ))}
                    </ul>
                  )}
                </dd>
              </div>
              <div>
                <dt>{ko ? `그룹 (${groups.length})` : `Groups (${groups.length})`}</dt>
                <dd>
                  {groups.length === 0 ? none : (
                    <ul className="rc-list">
                      {groups.map(group => (
                        <li key={`${group.siteId}:${group.id}`}>
                          {group.label} <span className="rc-tag">{group.id}</span>
                          <span className="rc-tag">{group.siteId}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </dd>
              </div>
              <div>
                <dt>{ko ? `운영체제 (${systems.length})` : `Operating systems (${systems.length})`}</dt>
                <dd>
                  {systems.length === 0 ? none : (
                    <ul className="rc-list">
                      {systems.map(system => (
                        <li key={system.id}>{system.label} <span className="rc-tag">{system.id}</span></li>
                      ))}
                    </ul>
                  )}
                </dd>
              </div>
            </dl>
          </section>
          </div>
        </details>
      </div>
    </div>
  );
}

export function ConsoleRoot({
  session, liveSession, inventory, sessionRevision, sessionExpiryWarning, blocked,
  onSignIn, onLogout, onRefresh, onSessionLost,
}: ConsoleRootProps) {
  const sessionLost = onSessionLost ?? onRefresh;
  const dutyState = parseSessionDuty(session);
  const restricted = dutyState.kind !== "none";
  const clientsAllowed = session.permissions.clients === true;
  const devicesMode = restrictedDevicesMode(dutyState, clientsAllowed);
  const restrictedDuty = dutyState.kind === "restricted" ? dutyState.duty : null;
  const expiryAt = restrictedDuty !== null
    && (restrictedDuty.role === "employee" || restrictedDuty.role === "delegate")
    ? dutyUntilMillis(restrictedDuty) : null;
  const [route, setRoute] = useState<ResolvedRoute>(() =>
    routeFromHashFor(typeof window === "undefined" ? "" : window.location.hash, restricted));
  const [ko, setKo] = useState<boolean>(initialKorean);
  const [searchRequest, setSearchRequest] = useState(0);
  const [localSearchRequest, setLocalSearchRequest] = useState(0);
  const [expiredFor, setExpiredFor] = useState<number | null>(() =>
    expiryAt !== null && restrictedDuty !== null && isDutyExpired(restrictedDuty) ? expiryAt : null);
  const dutyExpired = expiryAt !== null && restrictedDuty !== null
    && (expiredFor === expiryAt || isDutyExpired(restrictedDuty));
  const fleetKey = [
    sessionRevision ?? "",
    session.organization.id,
    session.principal.id,
    session.principal.role,
    session.scopeRevision,
    clientsAllowed ? "clients" : "no-clients",
    restricted ? "restricted" : "full",
    dutyState.kind === "restricted" ? `duty:${dutyState.duty.role}` : `duty:${dutyState.kind}`,
  ].join("\u0000");
  const fleetContextRef = useRef<{ readonly key: string; readonly context: FleetContext } | null>(null);
  const fleetKeyRef = useRef(fleetKey);
  fleetKeyRef.current = fleetKey;
  const fleetReadyRef = useRef(Boolean(sessionRevision) && !dutyExpired);
  fleetReadyRef.current = Boolean(sessionRevision) && !dutyExpired;
  const handleFleetContext = useCallback((context: FleetContext) => {
    if (!fleetReadyRef.current) return;
    fleetContextRef.current = { key: fleetKeyRef.current, context };
  }, []);
  const handleFleetDiscard = useCallback(() => {
    const stored = fleetContextRef.current;
    if (stored && stored.key === fleetKeyRef.current) fleetContextRef.current = null;
  }, []);

  useEffect(() => {
    if (expiryAt === null) return;
    const MAX_TIMEOUT = 2_147_483_647;
    let timer = 0;
    const arm = () => {
      const current = Date.now();
      if (current >= expiryAt) {
        setExpiredFor(expiryAt);
        return;
      }
      timer = window.setTimeout(arm, Math.min(expiryAt - current, MAX_TIMEOUT));
    };
    arm();
    return () => window.clearTimeout(timer);
  }, [expiryAt]);

  useEffect(() => {
    if (route === "devices") return;
    setSearchRequest(0);
    setLocalSearchRequest(0);
  }, [route]);

  useEffect(() => {
    const resolve = (hash: string) => routeFromHashFor(hash, restricted);
    const sync = () => setRoute(resolve(window.location.hash));
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest(".rc-legacy")) return;
      queueMicrotask(sync);
      window.setTimeout(sync, 0);
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    document.addEventListener("click", onClick);
    sync();
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
      document.removeEventListener("click", onClick);
    };
  }, [restricted]);

  useEffect(() => {
    const stored = fleetContextRef.current;
    if (stored && (stored.key !== fleetKey || !sessionRevision || dutyExpired)) {
      fleetContextRef.current = null;
    }
  }, [fleetKey, sessionRevision, dutyExpired]);

  const admin = canControlReports(session) && session.permissions.organization;
  const effectiveAdmin = restricted ? false : admin;
  const usesShell = !restricted && (route === "clients" || (route === "organization" && admin));

  if (dutyExpired) {
    return (
      <ConsoleApiProvider
        sessionRevision={sessionRevision ?? ""}
        scopeRevision={session.scopeRevision}
        onRefresh={onRefresh}
        onSessionLost={sessionLost}
        ko={ko}
      >
        <style>{STYLES}</style>
        <div className="rc-route-host" role="status" data-testid="console-expired">
          <div className="rc-route-host__body">
            <ForbiddenPage
              ko={ko}
              restricted={restricted}
              expired
              onRefresh={onRefresh}
              onLogout={onLogout}
            />
          </div>
        </div>
      </ConsoleApiProvider>
    );
  }

  if (!sessionRevision) {
    return (
      <ConsoleApiProvider
        sessionRevision=""
        scopeRevision={session.scopeRevision}
        onRefresh={onRefresh}
        onSessionLost={sessionLost}
        ko={ko}
      >
        <style>{STYLES}</style>
        <div className="rc-route-host" role="status" data-testid="console-loading">
          {ko ? "세션을 확인하는 중입니다…" : "Checking your session…"}
        </div>
      </ConsoleApiProvider>
    );
  }

  const goDevices = () => {
    setSearchRequest(value => value + 1);
    if (routeFromHashFor(window.location.hash, restricted) !== "devices") {
      window.location.hash = ROUTES.devices;
    }
    setRoute("devices");
  };

  const goLocalSearch = () => {
    if (
      route !== "devices"
      || routeFromHashFor(window.location.hash, restricted) !== "devices"
    ) {
      window.location.hash = ROUTES.devices;
      setRoute("devices");
    }
    setLocalSearchRequest(value => value + 1);
  };

  const handleSearch = () => {
    if (!restricted) {
      goDevices();
      return;
    }
    if (!canAccessRoute(dutyState, "devices", clientsAllowed)) return;
    if (devicesMode === "summary") return;
    if (devicesMode === "employee") {
      goLocalSearch();
      return;
    }
    goDevices();
  };
  const storedFleet = fleetContextRef.current;
  const fleetRestore = storedFleet !== null && storedFleet.key === fleetKey && Boolean(sessionRevision) && !dutyExpired
    ? storedFleet.context
    : null;

  let body: ReactNode;
  if (restricted) {
    const forbidden = <ForbiddenPage ko={ko} restricted />;
    if (route === "devices") {
      if (dutyState.kind === "restricted" && devicesMode === "employee") {
        body = (
          <EmployeeDesk
            session={session}
            duty={dutyState.duty}
            ko={ko}
            mode="employee"
            sessionRevision={sessionRevision}
            searchRequest={localSearchRequest}
          />
        );
      } else if (dutyState.kind === "restricted" && devicesMode === "fleet") {
        body = (
          <Fleet
            key={fleetKey}
            session={session}
            inventory={inventory}
            ko={ko}
            onRefresh={onRefresh}
            admin={false}
            searchRequest={searchRequest}
            restore={fleetRestore}
            onContext={handleFleetContext}
            onContextInvalidated={handleFleetDiscard}
          />
        );
      } else if (dutyState.kind === "restricted" && devicesMode === "summary") {
        body = (
          <EmployeeDesk
            session={session}
            duty={dutyState.duty}
            ko={ko}
            mode="summary"
            sessionRevision={sessionRevision}
          />
        );
      } else {
        body = forbidden;
      }
    } else if (route === "support" && dutyState.kind === "restricted" && canAccessRoute(dutyState, "support", clientsAllowed)) {
      body = (
        <RoutePage route="support" empty={ko ? "지원 티켓 기능을 사용할 수 없습니다." : "Support tickets are unavailable."}>
          <SupportTickets session={session} ko={ko} onSessionLost={onRefresh} />
        </RoutePage>
      );
    } else if (route === "settings") {
      body = <SettingsPage session={session} ko={ko} admin={effectiveAdmin} blocked={blocked} />;
    } else {
      body = forbidden;
    }
  } else if (route === "devices") {
    body = (
      <Fleet
        key={fleetKey}
        session={session}
        inventory={inventory}
        ko={ko}
        onRefresh={onRefresh}
        admin={admin}
        searchRequest={searchRequest}
        restore={fleetRestore}
        onContext={handleFleetContext}
        onContextInvalidated={handleFleetDiscard}
      />
    );
  } else if (usesShell) {
    body = (
      <div className="rc-page rc-page--flush rc-legacy">
        <ManagementShell
          inventory={inventory}
          liveSession={liveSession}
          onRefreshSession={onRefresh}
          onSessionLost={sessionLost}
          sessionRevision={sessionRevision}
          backgroundCheck={false}
          sessionExpiryWarning={sessionExpiryWarning}
          blocked={blocked}
          onSignIn={onSignIn}
          onLogout={onLogout}
        />
      </div>
    );
  } else if (route === "monitoring") {
    body = admin ? (
      <RoutePage route="monitoring" empty={ko ? "실시간 모니터링을 사용할 수 없습니다." : "Live monitoring is unavailable."}>
        <Monitoring session={session} ko={ko} onSessionLost={sessionLost} />
      </RoutePage>
    ) : <ForbiddenPage ko={ko} />;
  } else if (route === "teams") {
    body = admin ? (
      <RoutePage route="teams" empty={ko ? "팀 디렉터리를 사용할 수 없습니다." : "Team directory is unavailable."}>
        <TeamDirectory
          session={session}
          sessionRevision={sessionRevision}
          ko={ko}
          onSessionLost={sessionLost}
        />
      </RoutePage>
    ) : <ForbiddenPage ko={ko} />;
  } else if (route === "support") {
    body = (
      <RoutePage route="support" empty={ko ? "지원 티켓 기능을 사용할 수 없습니다." : "Support tickets are unavailable."}>
        <SupportTickets session={session} ko={ko} onSessionLost={onRefresh} />
      </RoutePage>
    );
  } else if (route === "rooms") {
    body = (
      <RoutePage route="rooms" empty={ko ? "협업 룸을 사용할 수 없습니다." : "Collaboration rooms are unavailable."}>
        <LiveRooms key={session.scopeRevision} ko={ko} revision={session.scopeRevision} />
      </RoutePage>
    );
  } else if (route === "settings") {
    body = <SettingsPage session={session} ko={ko} admin={admin} blocked={blocked} />;
  } else if (isAdminRoute(route)) {
    body = admin && session.principal.role === "admin" ? (
      <RoutePage route={route}>
        <Operations
          key={route}
          route={route}
          session={session}
          inventory={inventory}
          ko={ko}
          onRefresh={onRefresh}
        />
      </RoutePage>
    ) : <ForbiddenPage ko={ko} />;
  } else {
    body = <ForbiddenPage ko={ko} />;
  }

  const expiry = sessionExpiryWarning && !usesShell ? (
    <p className="rete-ms-session-expiry" data-testid="session-expiry" role="status">
      {ko
        ? "로그인이 5분 이내에 만료됩니다. 편집 중인 내용을 저장하세요."
        : "Your sign-in expires within 5 minutes. Save any edits."}
    </p>
  ) : null;

  return (
    <ConsoleApiProvider
      sessionRevision={sessionRevision}
      scopeRevision={session.scopeRevision}
      onRefresh={onRefresh}
      onSessionLost={sessionLost}
      ko={ko}
    >
      <style>{STYLES}</style>
      <ConsoleFrame
        session={session}
        sessionRevision={sessionRevision}
        ko={ko}
        onRefresh={onRefresh}
        onLogout={onLogout}
        admin={effectiveAdmin}
        route={route}
        onLanguage={(remember = true) => setKo(value => {
          const next = !value;
          if (remember) rememberLanguage(next);
          return next;
        })}
        onSearch={handleSearch}
      >
        <div className="rc-route-host">
          {expiry}
          <div className="rc-route-host__body">{body}</div>
        </div>
      </ConsoleFrame>
    </ConsoleApiProvider>
  );
}
