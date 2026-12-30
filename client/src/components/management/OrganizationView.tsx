import type { ReactNode } from "react";
import type { InventoryError, ManagementSession, Option, OrganizationViewProps } from "./contracts.ts";
import { useOrganizationNavigation } from "./OrganizationNavigation.tsx";
import { OrganizationAccess, useOrganizationAccessEnabled } from "./OrganizationAccess.tsx";
import { TeamPanel, useTeamPanelEnabled } from "./teams/TeamPanel.tsx";
import { DevicePanel, useDevicePanelEnabled } from "./scopedDevices/DevicePanel.tsx";
import { useWorkspaceLanguage } from "./workspaceLanguage.ts";
import "./organization.css";
const KST_TIME_ZONE = "Asia/Seoul";

const koreanDateTimeFormatter = new Intl.DateTimeFormat("ko-KR", {
  timeZone: KST_TIME_ZONE,
  year: "numeric",
  month: "numeric",
  day: "numeric",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function formatKoreanDateTime(iso: string): string | null {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const parts = koreanDateTimeFormatter.formatToParts(new Date(parsed));
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find(entry => entry.type === type)?.value ?? "";
  const hour = part("hour");
  const minute = part("minute");
  if (!hour || !minute) return null;
  return `${part("year")}년 ${part("month")}월 ${part("day")}일 (${part("weekday")}) ${hour}:${minute} KST`;
}

const englishDateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: KST_TIME_ZONE,
  year: "numeric",
  month: "short",
  day: "numeric",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function formatEnglishDateTime(iso: string): string | null {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  const parts = englishDateTimeFormatter.formatToParts(new Date(parsed));
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find(entry => entry.type === type)?.value ?? "";
  const hour = part("hour");
  const minute = part("minute");
  if (!hour || !minute) return null;
  return `${part("month")} ${part("day")}, ${part("year")} (${part("weekday")}) ${hour}:${minute} KST`;
}

const ROLE_LABELS: Readonly<Record<string, string>> = {
  owner: "조직 관리자",
  admin: "조직 관리자",
  manager: "조직 관리자",
  member: "조직 구성원",
  viewer: "기기 조회자",
};

const ENGLISH_ROLE_LABELS: Readonly<Record<string, string>> = {
  owner: "Organization admin",
  admin: "Organization admin",
  manager: "Organization admin",
  member: "Organization member",
  viewer: "Device viewer",
};

function roleLabel(role: string, english: boolean): string {
  const trimmed = role.trim();
  if (!trimmed) return english ? "Unassigned role" : "역할 미지정";
  const labels = english ? ENGLISH_ROLE_LABELS : ROLE_LABELS;
  return labels[trimmed.toLowerCase()] ?? trimmed;
}

function roleTone(role: string): string {
  const normalized = role.trim().toLowerCase();
  if (normalized === "admin" || normalized === "owner" || normalized === "manager") return "org-role--admin";
  if (normalized === "viewer") return "org-role--viewer";
  return "org-role--member";
}

const OS_LABELS: Readonly<Record<string, string>> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
};

function optionLabel(option: Option, fallback: string): string {
  const trimmed = option.label.trim();
  return trimmed.length > 0 ? trimmed : fallback;
}

const PERMISSIONS: readonly {
  readonly key: keyof ManagementSession["permissions"];
  readonly label: string;
  readonly description: string;
  readonly englishLabel: string;
  readonly englishDescription: string;
}[] = [
  {
    key: "clients",
    label: "설치본 조회",
    description: "허용 범위 안의 설치본 목록과 상세를 조회합니다.",
    englishLabel: "View installs",
    englishDescription: "View the list and details of installs within the allowed scope.",
  },
  {
    key: "organization",
    label: "조직 정보 조회",
    description: "조직명, 현재 세션, 관리 범위를 조회합니다.",
    englishLabel: "View organization information",
    englishDescription: "View the organization name, current session, and management scope.",
  },
];

interface ErrorCopy {
  readonly title: string;
  readonly description: string;
  readonly hint: string;
  readonly action: string;
}

function errorCopy(error: InventoryError): ErrorCopy {
  if (error.status === 401) {
    return {
      title: "로그인이 필요합니다",
      description: "세션이 만료되어 조직 정보를 더 이상 표시하지 않습니다.",
      hint: "다시 로그인한 뒤 조직 정보를 확인해 주세요.",
      action: "다시 시도",
    };
  }
  if (error.status === 403) {
    if (error.code === "no-membership") {
      return {
        title: "소속된 조직이 없습니다",
        description: "이 계정은 아직 어떤 조직에도 배정되지 않았습니다.",
        hint: "조직 배정이 필요하면 조직 관리자에게 문의하세요.",
        action: "다시 확인",
      };
    }
    return {
      title: "조직 정보를 볼 권한이 없습니다",
      description: "조직 정보 조회 권한이 없어 내용을 표시하지 않습니다.",
      hint: "권한이 필요하면 조직 관리자에게 문의하세요.",
      action: "다시 확인",
    };
  }
  if (error.status === 404) {
    return {
      title: "조직 정보를 찾을 수 없습니다",
      description: "조직이 해제되었거나 접근 범위가 변경되었습니다.",
      hint: "다시 시도한 뒤에도 같으면 조직 관리자에게 문의하세요.",
      action: "다시 시도",
    };
  }
  if (error.status === 400) {
    if (error.code === "cursor-expired") {
      return {
        title: "조회 기준이 만료되었습니다",
        description: "권한 범위나 동기화 기준이 바뀌어 이전 요청을 표시할 수 없습니다.",
        hint: "새 기준으로 조직 정보를 다시 불러와 주세요.",
        action: "다시 시도",
      };
    }
    return {
      title: "조직 정보 요청을 확인할 수 없습니다",
      description: "요청 형식이 올바르지 않아 조직 정보를 표시하지 않습니다.",
      hint: "다시 시도한 뒤에도 같으면 조직 관리자에게 문의하세요.",
      action: "다시 시도",
    };
  }
  return {
    title: "조직 정보를 불러오지 못했습니다",
    description: "서버가 일시적으로 응답하지 않습니다.",
    hint: "잠시 후 다시 시도해 주세요.",
    action: "다시 시도",
  };
}

const ICON_PATHS = {
  building: (
    <>
      <path d="M4 21h16" />
      <path d="M6 21V5.5A1.5 1.5 0 0 1 7.5 4h9A1.5 1.5 0 0 1 18 5.5V21" />
      <path d="M9.5 8h1M13.5 8h1M9.5 12h1M13.5 12h1M10 21v-4h4v4" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </>
  ),
  shield: (
    <>
      <path d="M12 3 5 6v5c0 4.2 3 7.6 7 9 4-1.4 7-4.8 7-9V6l-7-3Z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  scope: (
    <>
      <path d="M9 6h11M9 12h11M9 18h11" />
      <path d="M4 6h.01M4 12h.01M4 18h.01" />
    </>
  ),
  alert: (
    <>
      <path d="M12 4 3.5 19h17L12 4Z" />
      <path d="M12 10v4M12 16.5h.01" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  minus: <path d="M5 12h14" />,
  refresh: (
    <>
      <path d="M20 11a8 8 0 0 0-14.6-4L4 9" />
      <path d="M4 5v4h4" />
      <path d="M4 13a8 8 0 0 0 14.6 4L20 15" />
      <path d="M20 19v-4h-4" />
    </>
  ),
  lock: (
    <>
      <rect x="5" y="10.5" width="14" height="10" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ),
} as const;

type IconName = keyof typeof ICON_PATHS;

function Icon({ name, size = 18 }: { readonly name: IconName; readonly size?: number }) {
  return (
    <svg className="org-icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {ICON_PATHS[name]}
    </svg>
  );
}

function OrganizationLoading() {
  return (
    <div className="org-view" data-testid="organization" aria-busy="true">
      <div className="org-state" role="status" aria-live="polite">
        <span className="org-state__icon org-state__icon--busy">
          <span className="org-spin"><Icon name="refresh" /></span>
        </span>
        <p className="org-eyebrow">조직 정보</p>
        <p className="org-state__title">조직 정보를 불러오는 중입니다</p>
        <p className="org-state__desc">조직명, 현재 역할과 관리 범위를 확인하고 있습니다.</p>
      </div>
      <div className="org-skeleton" aria-hidden="true">
        <span className="org-skeleton__line org-skeleton__line--title" />
        <span className="org-skeleton__line org-skeleton__line--meta" />
        <div className="org-skeleton__grid">
          <span className="org-skeleton__block" />
          <span className="org-skeleton__block" />
        </div>
      </div>
    </div>
  );
}

function OrganizationError({ error, onRetry }: { readonly error: InventoryError; readonly onRetry: () => void }) {
  const copy = errorCopy(error);
  return (
    <div className="org-view" data-testid="organization">
      <section className="org-state org-state--error" role="alert">
        <span className="org-state__icon org-state__icon--error"><Icon name="alert" size={22} /></span>
        <p className="org-eyebrow">조직 정보</p>
        <h1 className="org-state__title">{copy.title}</h1>
        <p className="org-state__desc">{copy.description}</p>
        <p className="org-state__hint">{copy.hint}</p>
        <button type="button" className="org-button" onClick={onRetry}>
          <Icon name="refresh" size={16} />
          <span>{copy.action}</span>
        </button>
        <p className="org-state__code">
          오류 코드 <span className="org-mono">{error.status} {error.code}</span>
        </p>
      </section>
    </div>
  );
}

function ScopeList({
  heading, icon, count, emptyText, english, children,
}: {
  readonly heading: string;
  readonly icon: IconName;
  readonly count: number;
  readonly emptyText: string;
  readonly english: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="org-scope-group">
      <div className="org-scope-group__head">
        <h3 className="org-subhead">
          <span className="org-subhead__icon"><Icon name={icon} /></span>
          {heading}
        </h3>
        <span className="org-count" aria-label={english ? `${count} items` : `${count}개`}>{count}</span>
      </div>
      {count === 0 ? (
        <p className="org-empty">{emptyText}</p>
      ) : (
        <ul className="org-scope-list">{children}</ul>
      )}
    </div>
  );
}

function OrganizationContent({
  session, refreshing, onBrowseClients, onboardingQueue, enrollmentAudit, retiredInventory, receiptHistory,
  serviceAuditSummary, groupHealth, siteReviewQueue, memberScopes, assetLookup, trustRollout,
}: {
  readonly session: ManagementSession;
  readonly refreshing: boolean;
  readonly onBrowseClients: OrganizationViewProps["onBrowseClients"];
  readonly onboardingQueue: ReactNode;
  readonly enrollmentAudit: ReactNode;
  readonly retiredInventory: ReactNode;
  readonly receiptHistory: ReactNode;
  readonly serviceAuditSummary: ReactNode;
  readonly groupHealth: ReactNode;
  readonly siteReviewQueue: ReactNode;
  readonly memberScopes: ReactNode;
  readonly assetLookup: ReactNode;
  readonly trustRollout: ReactNode;
}) {
  const language = useWorkspaceLanguage();
  const english = language === "en";
  const showAccess = useOrganizationAccessEnabled(session) && !refreshing;
  const showTeams = useTeamPanelEnabled() && session.permissions.organization && !refreshing;
  const showDevices = useDevicePanelEnabled() && !refreshing && session.permissions.organization &&
    session.permissions.clients && session.principal.role === "admin";
  const membersPanel = showAccess || showTeams || showDevices
    ? <>{memberScopes}{showAccess && <OrganizationAccess session={session} />}
        {showTeams && <TeamPanel session={session} />}{showDevices && <DevicePanel session={session} />}</>
    : memberScopes;
  const { navigation, destination, showNavigation } = useOrganizationNavigation({
    asset: assetLookup,
    health: groupHealth, review: siteReviewQueue,
    onboarding: onboardingQueue,
    retired: retiredInventory,
    enrollment: enrollmentAudit, members: membersPanel,
    receipts: receiptHistory, service: serviceAuditSummary,
  }, session.permissions.organization && session.principal.role === "admin");
  const organizationName = session.organization.label.trim() || (english ? "Unnamed organization" : "이름 없는 조직");
  const organizationId = session.organization.id.trim() || "—";
  const principalName = session.principal.label.trim() || (english ? "Unnamed account" : "이름 없는 계정");
  const principalId = session.principal.id.trim() || "—";
  const syncedAt = english ? formatEnglishDateTime(session.syncedAt) : formatKoreanDateTime(session.syncedAt);
  const scopeRevision = session.scopeRevision || "—";
  const { sites, groups, os } = session.scope;
  const siteNames = new Map(sites.map(site => [site.id, optionLabel(site, site.id)]));
  const scopeTotal = sites.length + groups.length + os.length;
  const browseClients = !refreshing && session.permissions.organization && session.permissions.clients
    ? onBrowseClients : undefined;

  return (
    <div className="org-view" data-testid="organization">
      <header className="org-hero">
        <div className="org-hero__main">
          <span className="org-hero__icon"><Icon name="building" /></span>
          <div className="org-hero__text">
            <p className="org-eyebrow">{english ? "Organization" : "조직 정보"}</p>
            <h1 className="org-hero__title">{organizationName}</h1>
            <p className="org-hero__id">{english ? "Organization ID" : "조직 ID"} <span className="org-mono">{organizationId}</span></p>
          </div>
        </div>
        <span className="org-badge">
          <Icon name="lock" size={16} />{english
            ? (showNavigation ? "Organization details" : "Read-only")
            : (showNavigation ? "조직 기본 정보 조회" : "조회 전용")}
        </span>
      </header>

      {refreshing && (
        <div className="org-notice org-notice--sync" role="status" aria-live="polite">
          <span className="org-notice__icon org-spin"><Icon name="refresh" size={16} /></span>
          <p className="org-notice__text">
            <strong>{english ? "Syncing" : "동기화 중"}</strong>
            <span>{english
              ? " Re-checking the latest organization information. The content below shows the last confirmed values."
              : " 최신 조직 정보를 다시 확인하고 있습니다. 아래 내용은 마지막으로 확인된 값입니다."}</span>
          </p>
        </div>
      )}

      {!session.permissions.organization && (
        <div className="org-notice org-notice--warn" role="status">
          <span className="org-notice__icon"><Icon name="alert" size={16} /></span>
          <p className="org-notice__text">
            <strong>{english ? "No permission to view organization information" : "조직 정보 조회 권한 없음"}</strong>
            <span>{english
              ? " The content shown is the last confirmed value and will be cleared if permission is revoked."
              : " 현재 표시된 내용은 마지막으로 확인된 값이며, 권한이 회수되면 지워집니다."}</span>
          </p>
        </div>
      )}

      {navigation}
      {destination("asset", assetLookup)}
      {destination("members", membersPanel)}
      {destination("overview", <div className="org-grid">
        <section className="org-card" aria-labelledby="org-session-heading">
          <header className="org-card__head">
            <h2 id="org-session-heading" className="org-card__title">
              <span className="org-card__title-icon"><Icon name="user" /></span>
              {english ? "Current session" : "현재 세션"}
            </h2>
          </header>

          <dl className="org-facts">
            <div className="org-fact">
              <dt>{english ? "Account" : "계정"}</dt>
              <dd>
                <span className="org-fact__strong">{principalName}</span>
                <span className="org-fact__sub">{english ? "Account ID" : "계정 ID"} <span className="org-mono">{principalId}</span></span>
              </dd>
            </div>
            <div className="org-fact">
              <dt>{english ? "Role" : "역할"}</dt>
              <dd>
                <span className={`org-role ${roleTone(session.principal.role)}`}>{roleLabel(session.principal.role, english)}</span>
                <span className="org-fact__sub">{english
                  ? "Role within the organization as verified by the server."
                  : "서버가 확인한 조직 내 역할입니다."}</span>
              </dd>
            </div>
            <div className="org-fact">
              <dt>
                <span className="org-fact__dt-icon"><Icon name="clock" size={14} /></span>
                {english ? "Last synced" : "동기화 시각"}
              </dt>
              <dd>
                {syncedAt === null ? (
                  <span className="org-fact__strong org-fact__strong--warn">{english
                    ? "Sync time unavailable"
                    : "동기화 시각을 확인할 수 없습니다"}</span>
                ) : (
                  <time className="org-fact__strong" dateTime={session.syncedAt} title={english ? "Korea Standard Time (KST)" : "한국 표준시 (KST)"}>
                    {syncedAt}
                  </time>
                )}
                <span className="org-fact__sub">
                  {session.syncedAt}
                  <span aria-hidden="true"> · </span>
                  {english ? "Time zone: Korea Standard Time (KST)" : "시간대: 한국 표준시 (KST)"}
                </span>
              </dd>
            </div>
            <div className="org-fact">
              <dt>{english ? "Scope version" : "범위 버전"}</dt>
              <dd>
                <span className="org-mono org-fact__strong">{scopeRevision}</span>
                <span className="org-fact__sub">{english
                  ? "A new version is issued whenever the permission scope changes."
                  : "권한 범위가 바뀌면 새 버전으로 다시 확인합니다."}</span>
              </dd>
            </div>
          </dl>

          <div className="org-permissions">
            <h3 className="org-subhead">
              <span className="org-subhead__icon"><Icon name="shield" /></span>
              {english ? "Feature permissions" : "기능 권한"}
            </h3>
            <ul className="org-perm-list">
              {PERMISSIONS.map(permission => {
                const granted = session.permissions[permission.key];
                return (
                  <li key={permission.key} className={`org-perm ${granted ? "org-perm--granted" : "org-perm--absent"}`}>
                    <span className="org-perm__icon"><Icon name={granted ? "check" : "minus"} size={16} /></span>
                    <span className="org-perm__body">
                      <span className="org-perm__label">{english ? permission.englishLabel : permission.label}</span>
                      <span className="org-perm__desc">{english ? permission.englishDescription : permission.description}</span>
                    </span>
                    <span className="org-perm__state">{granted
                      ? (english ? "Granted" : "허용")
                      : (english ? "Not granted" : "권한 없음")}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        </section>

        <section className="org-card" aria-labelledby="org-scope-heading">
          <header className="org-card__head">
            <h2 id="org-scope-heading" className="org-card__title">
              <span className="org-card__title-icon"><Icon name="scope" /></span>
              {english ? "Management scope" : "관리 범위"}
            </h2>
            <span className="org-badge">{english
              ? `Access scope: ${scopeTotal} items`
              : `접근 범위 ${scopeTotal}개 항목`}</span>
          </header>
          <p className="org-card__lead">
            {english
              ? "Only the sites, groups, and operating systems this account can access are shown. Organization information outside this scope is hidden."
              : "이 계정이 접근할 수 있는 사업장, 그룹, 운영체제만 표시합니다. 범위 밖 조직 정보는 표시되지 않습니다."}
          </p>

          <div className="org-scope-groups">
            <ScopeList heading={english ? "Sites" : "사업장"} icon="building" count={sites.length} english={english}
              emptyText={english
                ? "No sites are allowed. Ask your organization admin about scope assignment."
                : "허용된 사업장이 없습니다. 조직 관리자에게 범위 배정을 문의하세요."}>
              {sites.map(site => (
                <li key={site.id} className="org-scope-item">
                  <span className="org-scope-item__label">{optionLabel(site, site.id)}</span>
                  <span className="org-scope-item__meta">
                    <span className="org-scope-item__tag">{english ? "Site" : "사업장"}</span>
                    <span className="org-mono">{site.id}</span>
                  </span>
                  {browseClients && site.id.trim() && (
                    <button type="button" className="org-button org-scope-item__browse"
                      data-testid="browse-site" data-scope-id={site.id}
                      aria-label={english
                        ? `Open device list for ${optionLabel(site, site.id)} site`
                        : `${optionLabel(site, site.id)} 사업장 기기 목록 열기`}
                      onClick={() => browseClients(site.id, null)}>
                      {english ? "Open device list" : "기기 목록 열기"}
                    </button>
                  )}
                </li>
              ))}
            </ScopeList>

            <ScopeList heading={english ? "Groups" : "그룹"} icon="user" count={groups.length} english={english}
              emptyText={english
                ? "No groups are allowed. Ask your organization admin about group assignment."
                : "허용된 그룹이 없습니다. 그룹 배정은 조직 관리자에게 문의하세요."}>
              {groups.map(group => (
                <li key={group.id} className="org-scope-item">
                  <span className="org-scope-item__label">{optionLabel(group, group.id)}</span>
                  <span className="org-scope-item__meta">
                    <span className="org-scope-item__tag">{english ? "Assigned site" : "소속 사업장"}</span>
                    <span>{siteNames.get(group.siteId) ?? group.siteId}</span>
                  </span>
                  {browseClients && group.id.trim() && group.siteId.trim() && siteNames.has(group.siteId) && (
                    <button type="button" className="org-button org-scope-item__browse"
                      data-testid="browse-group" data-scope-id={group.id}
                      aria-label={english
                        ? `Open device list for ${optionLabel(group, group.id)} group (${siteNames.get(group.siteId)} site)`
                        : `${optionLabel(group, group.id)} 그룹 기기 목록 열기 (${siteNames.get(group.siteId)} 사업장)`}
                      onClick={() => browseClients(group.siteId, group.id)}>
                      {english ? "Open device list" : "기기 목록 열기"}
                    </button>
                  )}
                </li>
              ))}
            </ScopeList>

            <ScopeList heading={english ? "Operating systems" : "운영체제"} icon="shield" count={os.length} english={english}
              emptyText={english ? "No operating systems are allowed." : "허용된 운영체제가 없습니다."}>
              {os.map(option => (
                <li key={option.id} className="org-scope-item">
                  <span className="org-scope-item__label">
                    {optionLabel(option, OS_LABELS[option.id] ?? option.id)}
                  </span>
                  <span className="org-scope-item__meta">
                    <span className="org-mono">{option.id}</span>
                  </span>
                </li>
              ))}
            </ScopeList>
          </div>
        </section>
      </div>)}

      {trustRollout}
      {destination("health", groupHealth)}
      {destination("review", siteReviewQueue)}
      {destination("onboarding", onboardingQueue)}
      {destination("enrollment", enrollmentAudit)}
      {destination("retired", retiredInventory)}
      {destination("receipts", receiptHistory)}
      {destination("service", serviceAuditSummary)}

      <p className="org-footnote">
        <span className="org-footnote__icon"><Icon name="info" size={16} /></span>
        <span>
          {english
            ? (showNavigation
              ? "Organization details are read-only. Organization name changes, member invitations, and role editing will be available in a future release. Scope changes and permission revocations take effect on the next sync."
              : "Current organization information is read-only. Organization name changes, member invitations, and role editing will be available in a future release. Scope changes and permission revocations take effect on the next sync.")
            : <>
              {showNavigation ? "조직 기본 정보는 조회만 제공합니다." : "현재 조직 정보는 조회만 제공합니다."}
              {" "}조직명 변경, 구성원 초대, 역할 편집은 추후 제공됩니다.
              범위 변경이나 권한 회수는 다음 동기화 때 반영됩니다.
            </>}
        </span>
      </p>
    </div>
  );
}

export function OrganizationView({
  organization, onRetry, onBrowseClients, onboardingQueue, enrollmentAudit, retiredInventory, receiptHistory,
  serviceAuditSummary, groupHealth, siteReviewQueue, memberScopes, assetLookup, trustRollout,
}: OrganizationViewProps & { readonly trustRollout?: ReactNode }) {
  if (organization.kind === "loading") return <OrganizationLoading />;
  if (organization.kind === "error") return <OrganizationError error={organization.error} onRetry={onRetry} />;
  return <OrganizationContent session={organization.data} refreshing={organization.refreshing}
    onBrowseClients={onBrowseClients} onboardingQueue={onboardingQueue} enrollmentAudit={enrollmentAudit}
    retiredInventory={retiredInventory} receiptHistory={receiptHistory} serviceAuditSummary={serviceAuditSummary}
    groupHealth={groupHealth} siteReviewQueue={siteReviewQueue} memberScopes={memberScopes} assetLookup={assetLookup} trustRollout={trustRollout} />;
}
