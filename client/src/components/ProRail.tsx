// Left rail for the Pro layout: fixed groups for remote desktop, remote CLI and security/management.
import { connectionModeAvailable } from "../modules/connectionModes";
import { useLang } from "../lib/i18n";
import { store, tabOrder, useSessionTitle, useStore, type Session } from "../lib/store";
import { IconGrid, IconHistory, IconHome, IconKey, IconLayers, IconMonitor, IconTerminal } from "./Icons";

type InlineIconProps = React.ComponentProps<typeof IconHome> & { size?: number };

function IconHeadset({ size = 17, ...props }: InlineIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M5 13v-1a7 7 0 0 1 14 0v1" />
      <rect x="3" y="12.5" width="4" height="6" rx="2" />
      <rect x="17" y="12.5" width="4" height="6" rx="2" />
      <path d="M19 18.5v.5a2.5 2.5 0 0 1-2.5 2.5h-3.75" />
      <rect x="9.25" y="20.5" width="3.5" height="2" rx="1" />
    </svg>
  );
}

function IconUsers({ size = 17, ...props }: InlineIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <circle cx="9" cy="7.5" r="3.5" />
      <path d="M2 20v-1.5a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4V20" />
      <path d="M16.5 4a3.5 3.5 0 0 1 0 7" />
      <path d="M22 20v-1.5a4 4 0 0 0-3-3.87" />
    </svg>
  );
}

export type ProPage =
  | "home"
  | "devices"
  | "multiview"
  | "sessions"
  | "terminal"
  | "support"
  | "otp-vault"
  | "history"
  | "modules"
  | "portal"
  | "customer";

type RailItemProps = {
  id: ProPage;
  page: ProPage;
  onPage: (p: ProPage) => void;
  onNavigate: () => void;
  icon: typeof IconHome;
  label: string;
  badge?: string;
};

function RailItem({ id, page, onPage, onNavigate, icon: Icon, label, badge }: RailItemProps) {
  const active = page === id;
  return (
    <button
      type="button"
      className={`pro-nav-item${active ? " active" : ""}`}
      aria-current={active ? "page" : undefined}
      title={label}
      data-testid={`client-nav-${id}`}
      onClick={() => {
        onNavigate();
        onPage(id);
      }}
    >
      <Icon size={17} aria-hidden="true" />
      <span className="pro-nav-mode-label">{label}</span>
      {badge && <span className="pro-nav-badge">{badge}</span>}
    </button>
  );
}

export function ProRail({ page, onPage, onNavigate }: { page: ProPage; onPage: (p: ProPage) => void; onNavigate: () => void }) {
  const ko = useLang() === "ko";
  const view = useStore((s) => s.view);
  const sessions = useStore((s) => s.sessions);
  const parkedTabs = useStore((s) => s.parkedTabs);
  const terminalAvailable = connectionModeAvailable("terminal");
  const otpPolicy = import.meta.env.RETE_DESKTOP && typeof __RETE_OTP_POLICY__ !== "undefined" && !!__RETE_OTP_POLICY__;
  const activeIds = tabOrder().filter((id) => id !== "home" && id !== "grid");
  const activeSessions = activeIds.flatMap((id) => {
    const session = sessions.find((s) => s.id === id && !parkedTabs.includes(s));
    return session ? [session] : [];
  });

  return (
    <nav className="pro-nav" data-testid="pro-navigation" aria-label={ko ? "프로 탐색" : "Pro navigation"}>
      <div className="pro-nav-section">
        <span className="pro-nav-label">{ko ? "원격 데스크탑" : "Remote desktop"}</span>
        <div className="pro-nav-modes" role="group" aria-label={ko ? "원격 데스크탑" : "Remote desktop"}>
          <RailItem id="home" page={page} onPage={onPage} onNavigate={onNavigate}
            icon={IconHome} label={ko ? "홈" : "Home"} />
          <RailItem id="devices" page={page} onPage={onPage} onNavigate={onNavigate}
            icon={IconMonitor} label={ko ? "원격 데스크탑" : "Remote desktop"} />
          <RailItem id="multiview" page={page} onPage={onPage} onNavigate={onNavigate}
            icon={IconGrid} label={ko ? "분할 데스크탑" : "Split desktops"} badge="1·2·4" />
          <RailItem id="sessions" page={page} onPage={onPage} onNavigate={onNavigate}
            icon={IconUsers} label={ko ? "그룹 세션" : "Group sessions"}
            badge={activeSessions.length > 0 ? String(activeSessions.length) : undefined} />
        </div>
      </div>
      {terminalAvailable && (
        <div className="pro-nav-section">
          <span className="pro-nav-label">{ko ? "원격 CLI" : "Remote CLI"}</span>
          <div className="pro-nav-modes" role="group" aria-label={ko ? "원격 CLI" : "Remote CLI"}>
            <RailItem id="terminal" page={page} onPage={onPage} onNavigate={onNavigate}
              icon={IconTerminal} label={ko ? "원격 CLI" : "Remote CLI"}
              badge={terminalAvailable ? (ko ? "4분할" : "4 panes") : undefined} />
          </div>
        </div>
      )}
      <div className="pro-nav-section">
        <span className="pro-nav-label">{ko ? "보안 · 관리" : "Security & management"}</span>
        <div className="pro-nav-modes" role="group" aria-label={ko ? "보안 · 관리" : "Security & management"}>
          <RailItem id="support" page={page} onPage={onPage} onNavigate={onNavigate}
            icon={IconHeadset} label={ko ? "고객지원" : "Support"} />
          {otpPolicy && (
            <RailItem id="otp-vault" page={page} onPage={onPage} onNavigate={onNavigate}
              icon={IconKey} label={ko ? "OTP 관리" : "Manage OTP"} />
          )}
          <RailItem id="history" page={page} onPage={onPage} onNavigate={onNavigate}
            icon={IconHistory} label={ko ? "최근 기록" : "History"} />
          <RailItem id="modules" page={page} onPage={onPage} onNavigate={onNavigate}
            icon={IconLayers} label={ko ? "모듈" : "Modules"} />
        </div>
      </div>
      {activeSessions.length > 0 && (
        <div className="pro-nav-section">
          <div className="pro-nav-heading">
            <span className="pro-nav-label">{ko ? "활성 세션" : "Active sessions"}</span>
            <span className="pro-nav-count">{activeSessions.length}</span>
          </div>
          <ul className="pro-nav-sessions">
            {activeSessions.map((session) => (
              <li key={session.id}>
                <ProSessionButton session={session} active={view === session.id} onSelect={() => { onNavigate(); store.setView(session.id); }} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </nav>
  );
}

function ProSessionButton({ session, active, onSelect }: { session: Session; active: boolean; onSelect: () => void }) {
  const title = useSessionTitle(session);
  const Icon = session.kind === "terminal" ? IconTerminal : IconMonitor;
  return (
    <button type="button" className={`pro-nav-session${active ? " active" : ""}`} aria-current={active ? "page" : undefined}
      title={title} onClick={onSelect}>
      <Icon size={16} aria-hidden="true" />
      <span className="pro-nav-session-title">{title}</span>
    </button>
  );
}
