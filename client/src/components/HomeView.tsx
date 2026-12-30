// 桌面端把本机和连接表单并列；控制端没有被控服务，用相同位置展示最近连接。
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { connectionModeAvailable } from "../modules/connectionModes";
import { saveConnectionChoice } from "../lib/connectionChoice";
import { api, type HostState } from "../lib/api";
import { fmtCode, hostAction } from "../lib/actions";
import { requestsPairing } from "../lib/connection-form";
import { selectLanguage, useLang, useT, type MsgKey } from "../lib/i18n";
import { problemText } from "../lib/messages";
import { serverStatus, showGrid, store, tabOrder, useSessionTitle, useStore, visibleRelay, type Session } from "../lib/store";
import { ConnectCard } from "./ConnectCard";
import { DeviceList } from "./DeviceList";
import { HomeWidgets } from "./HomeWidgets";
import { ProDestination } from "./ProDestination";
import { IconAppWindow, IconCheck, IconChevron, IconCopy, IconGlobe, IconGrid, IconLock, IconMonitor, IconRefresh, IconShieldCheck, IconTerminal, IconWarn } from "./Icons";
import { ServiceNotice } from "./ServiceNotice";
import { PairingCode } from "./PairingCode";
import { SimpleHome } from "./SimpleHome";
import { AccessToggle } from "./SettingsView";
import { loadModuleEntry, type TerminalEntry } from "../modules/runtime";
import { localToolPreferences } from "../lib/local-tool-preferences";
import { localToolAvailable, localToolEnabled, useLocalToolEnabled } from "../modules/local-tools";
import "./reteDesign.css";
import "./reteHome.css";
import "./reteSidebar.css";
import "./proNavigation.css";
const LocalTerminals = lazy(() => loadModuleEntry<TerminalEntry>("terminal").then((m) => ({ default: m.LocalView })));
const HomeQuickTools = import.meta.env.VITE_RETE_HOME === "1"
  ? lazy(() => import("./HomeQuickTools").then((m) => ({ default: m.HomeQuickTools }))) : null;
const loadHistory = import.meta.env.VITE_RETE_LOCAL_HISTORY === "1" ? () => import("./LocalHistory") : null;
const LocalHistory = loadHistory ? lazy(loadHistory) : null;
if (loadHistory && typeof window !== "undefined" && localToolAvailable("ui.history")) {
  const activate = () => {
    if (localToolEnabled("ui.history")) void loadHistory().then(unsubscribe, () => {});
  };
  const unsubscribe = localToolPreferences().subscribe(activate);
  activate();
}
const REDESIGN = import.meta.env.VITE_RETE_REDESIGN === "1";
type UiMode = "simple" | "pro";
type ProPage = "home" | "connect" | "groups" | "recent";
const UI_MODE_KEY = "rete.ui.mode.v1";
const NARROW_QUERY = "(max-width: 759.99px)";
function matchesNarrow(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(NARROW_QUERY).matches;
}

function readUiMode(): UiMode {
  try {
    return globalThis.localStorage?.getItem(UI_MODE_KEY) === "simple" ? "simple" : "pro";
  } catch {
    return "pro";
  }
}

export function HomeView() {
  const t = useT();
  const lang = useLang();
  const homeEnabled = useLocalToolEnabled("ui.home");
  const historyEnabled = useLocalToolEnabled("ui.history");
  const host = useStore((s) => s.host);
  const gridAvailable = useStore(showGrid);
  const root = useRef<HTMLDivElement>(null);
  const [uiMode, setUiMode] = useState<UiMode>(() => (REDESIGN ? readUiMode() : "pro"));
  const [page, setPage] = useState<ProPage>("home");
  const homeFocus = useStore((s) => s.homeFocus);
  useEffect(() => { setPage("home"); }, [homeFocus]);
  // Desktop and narrow-screen collapse choices stay independent so resizing preserves each.
  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const [narrowCollapsed, setNarrowCollapsed] = useState(true);
  const [narrow, setNarrow] = useState(matchesNarrow);
  const sidebarCollapsed = narrow ? narrowCollapsed : desktopCollapsed;
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(NARROW_QUERY);
    const sync = () => {
      setNarrow(query.matches);
      if (query.matches) setNarrowCollapsed(true);
    };
    sync();
    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }
    query.addListener?.(sync);
    return () => query.removeListener?.(sync);
  }, []);
  const toggleSidebar = () => {
    if (narrow) setNarrowCollapsed((collapsed) => !collapsed);
    else setDesktopCollapsed((collapsed) => !collapsed);
  };
  const collapseNarrowSidebar = () => {
    if (narrow) setNarrowCollapsed(true);
  };
  const [actionTarget, setActionTarget] = useState<HTMLElement | null>(null);
  const showHost = !!api.host && (host === null || host.available);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const main = document.querySelector<HTMLElement>(".rete-main");
    if (main) main.scrollTop = 0;
    if (page !== "groups" && page !== "recent") return;
    const target = document.getElementById(page === "groups" ? "rete-groups" : "rete-recent");
    if (!target) return;
    if (!target.matches("a[href], button, input, select, textarea, [tabindex]")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
  }, [page]);
  // The shared title bar already renders the Rete mark and Settings; host only the extra home controls there.
  useLayoutEffect(() => {
    if (!REDESIGN || typeof document === "undefined") return;
    setActionTarget(document.querySelector<HTMLElement>(".rete-titlebar .title-actions"));
  }, []);
  // 跟手的高光只在主页、精确指针移动时更新。不要把帧循环或监听器留给远程画面。
  useEffect(() => {
    if (REDESIGN) return;
    const home = root.current;
    const mark = home?.querySelector<HTMLElement>(".crystal-mark");
    if (!home || !mark) return;
    const motion = matchMedia("(prefers-reduced-motion: no-preference) and (hover: hover)");
    let frame = 0;
    const move = (e: PointerEvent) => {
      if (!motion.matches) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const target = (e.target as Element).closest<HTMLElement>(".glass-panel, .choices, .connect-button, .code-entry");
        const box = target?.getBoundingClientRect();
        if (target && box) {
          target.style.setProperty("--shine-x", `${e.clientX - box.x}px`);
          target.style.setProperty("--shine-y", `${e.clientY - box.y}px`);
        }
        mark.style.setProperty("--tilt-x", `${(e.clientX / innerWidth - 0.5) * 26}deg`);
        mark.style.setProperty("--tilt-y", `${(0.5 - e.clientY / innerHeight) * 24}deg`);
      });
    };
    const reset = () => {
      cancelAnimationFrame(frame);
      mark.style.removeProperty("--tilt-x");
      mark.style.removeProperty("--tilt-y");
    };
    motion.addEventListener("change", reset);
    home.addEventListener("pointermove", move);
    home.addEventListener("pointerleave", reset);
    return () => {
      cancelAnimationFrame(frame);
      motion.removeEventListener("change", reset);
      home.removeEventListener("pointermove", move);
      home.removeEventListener("pointerleave", reset);
    };
  }, []);
  if (!REDESIGN) {
    return (
      <div className="home" ref={root}>
        <div className={`home-inner ${showHost ? "with-host" : "controller-only"}`}>
          <div className="connect-scroll"><ConnectCard /></div>
          <aside className="device-pane glass-panel">
            <div className="device-scroll">
              {showHost && <ThisDevice host={host} />}
              {HomeQuickTools && homeEnabled && <Suspense fallback={null}><HomeQuickTools /></Suspense>}
              <DeviceList />
              {LocalHistory && historyEnabled && <Suspense fallback={null}><LocalHistory /></Suspense>}
              {showHost && host?.runtime === "running" && host.controllers.length === 0 && (
                <p className="card-foot"><IconLock size={19} />{t("host.share")}</p>
              )}
            </div>
          </aside>
        </div>
      </div>
    );
  }
  const ko = lang === "ko";
  const standalone = api.kind !== "desktop";
  const chooseUiMode = (next: UiMode) => {
    setUiMode(next);
    setPage("home");
    try { globalThis.localStorage.setItem(UI_MODE_KEY, next); } catch { /* The choice still applies to this view. */ }
  };
  const changeLanguage = (next: "ko" | "en") => {
    if (lang === next) return;
    void selectLanguage(next, api);
  };
  const controls = (
    <>
      {standalone && (
        <div className="rete-lang" role="group" aria-label={ko ? "언어" : "Language"}>
          <IconGlobe size={15} aria-hidden="true" />
          <button type="button" lang="ko" aria-pressed={lang === "ko"} aria-label="한국어"
            className={lang === "ko" ? "active" : ""} onClick={() => changeLanguage("ko")}>한국어</button>
          <button type="button" lang="en" aria-pressed={lang === "en"} aria-label="English"
            className={lang === "en" ? "active" : ""} onClick={() => changeLanguage("en")}>EN</button>
        </div>
      )}
      <div className="rete-segmented" role="group" aria-label={ko ? "앱 화면 모드" : "App layout mode"}>
        <button type="button" data-testid="app-ui-mode-simple" aria-pressed={uiMode === "simple"}
          className={uiMode === "simple" ? "active" : ""} onClick={() => chooseUiMode("simple")}>
          {ko ? "심플" : "Simple"}
        </button>
        <button type="button" data-testid="app-ui-mode-pro" aria-pressed={uiMode === "pro"}
          className={uiMode === "pro" ? "active" : ""} onClick={() => chooseUiMode("pro")}>
          {ko ? "프로" : "Pro"}
        </button>
      </div>
    </>
  );
  const libraryLabel = sidebarCollapsed
    ? (ko ? "라이브러리 펼치기" : "Expand library")
    : (ko ? "라이브러리 접기" : "Collapse library");
  return (
    <div className="home rete-next" ref={root}>
      {actionTarget ? (
        createPortal(
          <div className="rete-home-actions" data-tauri-drag-region="false">{controls}</div>,
          actionTarget,
        )
      ) : (
        <header className="rete-top">
          <div className="rete-top-actions">{controls}</div>
        </header>
      )}
      {uiMode === "simple" ? (
        <div className="rete-simple">
          {showHost && <SimpleHostBar host={host} />}
          <div className="rete-simple-body"><SimpleHome onSwitchToPro={() => chooseUiMode("pro")} /></div>
          <RelayStatusStrip variant="simple" />
        </div>
      ) : (
        <div className={`rete-pro${sidebarCollapsed ? " rete-side-collapsed" : ""}`}>
          <aside className="rete-side" aria-label={ko ? "기기 라이브러리" : "Device library"}>
            <button
              type="button"
              className="rete-side-toggle"
              data-testid="library-toggle"
              aria-expanded={!sidebarCollapsed}
              aria-controls="rete-side-scroll"
              aria-label={libraryLabel}
              title={libraryLabel}
              onClick={toggleSidebar}
            >
              <span className="rete-side-toggle-label">{ko ? "장치 라이브러리" : "Device library"}</span>
              <IconChevron size={16} aria-hidden="true" />
            </button>
            <div id="rete-side-scroll" className="rete-side-scroll">
              <ProNavigation page={page} onPage={setPage} onNavigate={collapseNarrowSidebar} />
              <section className="rete-side-library" aria-labelledby="rete-library-label">
                <span id="rete-library-label" className="pro-nav-label">{ko ? "장치 라이브러리" : "Device library"}</span>
                <DeviceList />
              </section>
              {HomeQuickTools && homeEnabled && <Suspense fallback={null}><HomeQuickTools /></Suspense>}
            </div>
          </aside>
          <div className="rete-main-col">
            <div className="rete-main">
              {page === "home" ? (
                <HomeWidgets lang={lang} host={showHost ? <ThisDevice host={host} /> : <ControllerInvite ko={ko} />} connect={<ConnectCard compact />} history={LocalHistory && historyEnabled ? <Suspense fallback={null}><LocalHistory /></Suspense> : null}
                  {...(gridAvailable ? {
                    groups: (
                      <button type="button" className="ghost-btn small" data-testid="open-grid" onClick={() => store.setView("grid")}>
                        <IconGrid size={17} aria-hidden="true" />
                        {t("tabs.grid")}
                      </button>
                    ),
                  } : {})} />
              ) : (
                <ProDestination page={page} lang={lang} onHome={() => setPage("home")}
                  history={LocalHistory && historyEnabled ? <Suspense fallback={null}><LocalHistory /></Suspense> : null} />
              )}
            </div>
            <RelayStatusStrip variant="pro" />
          </div>
        </div>
      )}
    </div>
  );
}

type ProMode = "desktop" | "terminal";
const PRO_MODES: readonly { id: ProMode; icon: typeof IconMonitor; label: string; en: string }[] = [
  { id: "desktop", icon: IconMonitor, label: "원격 데스크탑", en: "Remote desktop" },
  { id: "terminal", icon: IconTerminal, label: "원격 CLI", en: "Remote CLI" },
];

// Left rail for the Pro layout: grouped actions for home, remote modes, sessions and recents.
function ProNavigation({ page, onPage, onNavigate }: { page: ProPage; onPage: (page: ProPage) => void; onNavigate?: () => void }) {
  const ko = useLang() === "ko";
  const draftMode = useStore((s) => s.draft.mode);
  const busy = useStore((s) => s.draft.busy);
  const error = useStore((s) => s.draft.error);
  const view = useStore((s) => s.view);
  const sessions = useStore((s) => s.sessions);
  const parkedTabs = useStore((s) => s.parkedTabs);
  const gridAvailable = useStore(showGrid);
  const modes = PRO_MODES.filter((m) => connectionModeAvailable(m.id));
  const activeIds = tabOrder().filter((id) => id !== "home" && id !== "grid");
  const activeSessions = activeIds.flatMap((id) => {
    const session = sessions.find((s) => s.id === id && !parkedTabs.includes(s));
    return session ? [session] : [];
  });
  const chooseMode = (mode: ProMode) => {
    onNavigate?.();
    saveConnectionChoice({ mode, preset: store.get().draft.preset });
    store.patchDraft({ mode, resolutionError: false, ...(!requestsPairing(error?.kind) && { error: null }) });
    onPage("connect");
  };

  return (
    <nav className="pro-nav" data-testid="pro-navigation" aria-label={ko ? "프로 탐색" : "Pro navigation"}>
      <div className="pro-nav-section">
        <span className="pro-nav-label">{ko ? "연결" : "Connect"}</span>
        <div className="pro-nav-modes" role="group" aria-label={ko ? "탐색" : "Navigate"}>
          <button type="button" className={`pro-nav-item${page === "home" ? " active" : ""}`}
            aria-current={page === "home" ? "page" : undefined} title={ko ? "홈" : "Home"}
            onClick={() => {
              onNavigate?.();
              onPage("home");
            }}>
            <IconAppWindow size={17} aria-hidden="true" />
            <span className="pro-nav-mode-label">{ko ? "홈" : "Home"}</span>
          </button>
          {modes.map((m) => {
            const Icon = m.icon;
            const label = ko ? m.label : m.en;
            const active = page === "connect" && (m.id === "terminal" ? draftMode === "terminal" : draftMode !== "terminal");
            return (
              <button key={m.id} type="button" className={`pro-nav-mode${active ? " active" : ""}`}
                aria-current={active ? "page" : undefined} title={label} disabled={busy} onClick={() => chooseMode(m.id)}>
                <Icon size={17} aria-hidden="true" />
                <span className="pro-nav-mode-label">{label}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="pro-nav-section">
        <span className="pro-nav-label">{ko ? "세션" : "Sessions"}</span>
        <div className="pro-nav-modes" role="group" aria-label={ko ? "세션" : "Sessions"}>
          <a className={`pro-nav-item${page === "groups" ? " active" : ""}`} href="#rete-groups"
            aria-current={page === "groups" ? "page" : undefined} title={ko ? "그룹 세션" : "Group sessions"}
            onClick={(e) => {
              e.preventDefault();
              onNavigate?.();
              onPage("groups");
            }}>
            <IconGrid size={17} aria-hidden="true" />
            <span className="pro-nav-mode-label">{ko ? "그룹 세션" : "Group sessions"}</span>
          </a>
          {gridAvailable && (
            <button type="button" className="pro-nav-item" title={ko ? "분할 데스크탑" : "Split desktops"}
              onClick={() => {
                onNavigate?.();
                store.setView("grid");
              }}>
              <IconGrid size={17} aria-hidden="true" />
              <span className="pro-nav-mode-label">{ko ? "분할 데스크탑" : "Split desktops"}</span>
            </button>
          )}
          <a className={`pro-nav-item${page === "recent" ? " active" : ""}`} href="#rete-recent"
            aria-current={page === "recent" ? "page" : undefined}
            title={ko ? "최근 연결" : "Recent connections"}
            onClick={(e) => {
              e.preventDefault();
              onNavigate?.();
              onPage("recent");
            }}>
            <IconRefresh size={17} aria-hidden="true" />
            <span className="pro-nav-mode-label">{ko ? "최근 연결" : "Recent connections"}</span>
          </a>
          {import.meta.env.RETE_DESKTOP && typeof __RETE_OTP_POLICY__ !== "undefined" && !!__RETE_OTP_POLICY__ && (
            <button type="button" className="pro-nav-item" data-testid="pro-otp"
              onClick={() => { onNavigate?.(); store.openSettings("otp"); }}>
              <IconShieldCheck size={17} aria-hidden="true" />
              <span className="pro-nav-mode-label">{ko ? "OTP 관리" : "Manage OTP"}</span>
            </button>
          )}
          <button type="button" className="pro-nav-item" data-testid="pro-modules" title={ko ? "모듈" : "Modules"}
            onClick={() => { onNavigate?.(); store.openSettings("modules"); }}>
            <IconGrid size={17} aria-hidden="true" />
            <span className="pro-nav-mode-label">{ko ? "모듈" : "Modules"}</span>
          </button>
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
                <ProSessionButton session={session} active={view === session.id} onSelect={() => { onNavigate?.(); store.setView(session.id); }} />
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

// 제어 전용 기기에서는 초대 코드를 만들 수 없으므로 가짜 코드 없이 자리와 안내만 보여 준다.
function ControllerInvite({ ko }: { ko: boolean }) {
  return (
    <section className="card host-card rete-controller-invite" aria-labelledby="controller-invite-title">
      <header className="card-head">
        <div className="host-identity">
          <h2 id="controller-invite-title" className="card-title rete-controller-invite-title" style={{ fontSize: 19 }}>
            <IconMonitor size={22} aria-hidden="true" />
            {ko ? "이 PC로 초대" : "Invite to this PC"}
          </h2>
          <p className="rete-controller-caption">{ko ? "6자리 제어 코드" : "6-digit control code"}</p>
        </div>
      </header>
      <p className="rete-controller-dots" aria-hidden="true">••• •••</p>
      <p className="rete-controller-note">
        {ko
          ? "이 기기는 제어 전용(컨트롤러)이라 초대 코드를 발급할 수 없습니다."
          : "This device is controller-only, so it cannot issue an invite code."}
      </p>
    </section>
  );
}

// Real relay status shared by Pro and Simple footers. Status comes from the store, never hardcoded.
function RelayStatusStrip({ variant }: { variant: "pro" | "simple" }) {
  const t = useT();
  const relay = useStore(visibleRelay);
  const status = serverStatus(relay);
  const product = api.kind === "desktop" ? "Rete Desktop" : "Rete Web";
  return (
    <footer
      className={`rete-relay-strip rete-relay-strip--${variant}`}
      data-testid="rete-relay-strip"
      data-status={status}
    >
      <span className="rete-relay-state" role="status">
        <span className={`rete-relay-dot is-${status}`} aria-hidden="true" />
        <span className="rete-relay-text">{t(`server.short.${status}`)}</span>
      </span>
      <span className="rete-relay-product">{product}</span>
    </footer>
  );
}

function SimpleHostBar({ host }: { host: HostState | null }) {
  const t = useT();
  const status = hostStatus(host);
  return (
    <section className="rete-simple-host" aria-label={t("host.title")}>
      <div className="rete-simple-host-head">
        <span className="rete-simple-host-label"><IconMonitor size={16} aria-hidden="true" />{t("host.title")}</span>
        <span className={`status-pill ${status.tone}`}><span className="dot" />{t(status.label)}</span>
        {host?.runtime === "running" && host.viewOnly != null && (
          <button type="button" className="text-btn simple-host-access" onClick={() => store.openSettings("host")}>
            {t("settings.remote")}
          </button>
        )}
      </div>
      {host && host.controllers.length > 0 && <Controllers host={host} />}
      {host?.runtime === "running" && <Codes host={host} />}
      {host && <HostAlerts host={host} />}
    </section>
  );
}
type Tone = "good" | "warn" | "bad" | "muted";
function hostStatus(h: HostState | null): { tone: Tone; label: MsgKey } {
  if (!h) return { tone: "muted", label: "host.status.starting" };
  if (h.runtime === "stopped") return { tone: "bad", label: "host.status.stopped" };
  if (h.runtime === "starting") return { tone: "warn", label: "host.status.starting" };
  if (h.runtime === "unknown") return { tone: "warn", label: "host.status.unknown" };
  if (h.runtime === "no-console") return { tone: "warn", label: "host.status.noConsole" };
  if (h.runtime === "elsewhere") return { tone: "muted", label: "host.status.elsewhere" };
  if (h.server.state === "connected" && h.code) return { tone: "good", label: "host.status.online" };
  if (h.server.state === "disconnected") return { tone: "bad", label: "host.status.offline" };
  return { tone: "warn", label: "host.status.connecting" };
}
function ThisDevice({ host }: { host: HostState | null }) {
  const t = useT();
  const name = useStore((s) => s.app?.hostname);
  const status = hostStatus(host);
  const running = host?.runtime === "running";
  const [viewing, setViewing] = useState(false);
  const count = connectionModeAvailable("terminal") ? host?.terminals.length ?? 0 : 0;
  useEffect(() => { if (!count) setViewing(false); }, [count]);
  return (
    <section className="card host-card" aria-labelledby="host-title">
      <header className="card-head">
        <div className="host-identity">
          <h2 id="host-title" className="card-title"><IconMonitor size={26} />{t("host.title")}</h2>
          {name && <p className="host-name ellipsis" title={name}>{name}</p>}
        </div>
        <span className={`status-pill ${status.tone}`}><span className="dot" />{t(status.label)}</span>
      </header>
      {running && host.controllers.length > 0 && <Controllers host={host} />}
      {running && count > 0 && (
        <>
          <button className="ghost-btn small" onClick={() => setViewing(true)}>
            <IconTerminal size={17} />{t("terminal.viewLocal", { n: count })}
          </button>
          {viewing && <Suspense fallback={<span className="spinner tiny" />}>
            <LocalTerminals terminals={host.terminals} onClose={() => setViewing(false)} />
          </Suspense>}
        </>
      )}
      {REDESIGN && running && <Codes host={host} />}
      {host && <HostAlerts host={host} />}
      {!REDESIGN && running && <Codes host={host} />}
      {running && host.viewOnly != null && (
        <details className="host-access">
          <summary>
            <IconShieldCheck size={21} />{t(host.viewOnly ? "host.accessView" : "host.accessControl")}
            <IconChevron size={20} />
          </summary>
          <AccessToggle viewOnly={host.viewOnly} />
          <button className="text-btn" onClick={() => store.openSettings("host")}>{t("settings.remote")}</button>
        </details>
      )}
    </section>
  );
}
function HostAlerts({ host }: { host: HostState }) {
  const t = useT();
  const perms = host.permissions;
  const showPerms = perms && (!host.viewOnly || perms.screen);
  const permTitle = t(host.viewOnly ? "host.perm.view" : "host.perm.title");
  const permRows = perms && (
    <>
      {perms.screen && (
        <div className="alert-row">
          <span>{t("host.perm.screen")}</span>
          <button className="ghost-btn small" onClick={() => hostAction({ cmd: "openPermission", pane: "screen" })}>
            {t("host.perm.open")}
          </button>
        </div>
      )}
      {perms.input && !host.viewOnly && (
        <div className="alert-row">
          <span>{t("host.perm.input")}</span>
          <button className="ghost-btn small" onClick={() => hostAction({ cmd: "openPermission", pane: "input" })}>
            {t("host.perm.open")}
          </button>
        </div>
      )}
    </>
  );
  return (
    <>
      <ServiceNotice runtime={host.runtime} onStart={() => hostAction({ cmd: "startService" })} />
      {showPerms && (REDESIGN && host.runtime === "running" ? (
        <details className="alert warn stack">
          <summary className="alert-title">
            <IconWarn size={16} />
            {permTitle}
            <IconChevron size={16} aria-hidden="true" />
          </summary>
          {permRows}
        </details>
      ) : (
        <div className="alert warn stack" role="alert">
          <div className="alert-title">
            <IconWarn size={16} />
            {permTitle}
          </div>
          {permRows}
        </div>
      ))}
      {host.windowsToGo && (
        <div className="alert warn">
          <IconWarn size={16} />
          <span className="alert-text">{t("host.windowsToGo")}</span>
        </div>
      )}
    </>
  );
}
function Codes({ host }: { host: HostState }) {
  const t = useT();
  const ko = useLang() === "ko";
  const [hidden, setHidden] = useState(false);
  const primary = useStore((st) => st.servers.length > 1 ? st.servers[0].server : null);
  const { code, pairing } = host;
  const [copied, setCopied] = useState<"code" | "pairing" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = async (what: "code" | "pairing") => {
    const value = host[what];
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(what);
    } catch {
      setCopied("failed");
    }
  };
  return (
    <div className="codes">
      <div className="code-main">
        <div className="code-label">
          <span>{t("host.code")}</span>
          {primary && <span className="field-hint ellipsis" title={primary}>{primary}</span>}
          <button className="icon-btn" title={t("host.newCode")} aria-label={t("host.newCode")} disabled={!code}
            onClick={() => store.setConfirm({ kind: "newCode" })}><IconRefresh size={20} /></button>
          {REDESIGN && (
            <button type="button" className="text-btn" data-testid="toggle-invite-code" disabled={!code}
              aria-label={hidden ? (ko ? "제어 코드 표시" : "Show control code") : (ko ? "제어 코드 숨기기" : "Hide control code")}
              onClick={() => setHidden((value) => !value)}>
              {hidden ? (ko ? "표시" : "Show") : (ko ? "숨김" : "Hide")}
            </button>
          )}
        </div>
        <button className="big-code" title={t("host.clickToCopy")} disabled={!code} onClick={() => copy("code")}>
          <span>{code ? (hidden ? "••• •••" : fmtCode(code)) : "––– –––"}</span>
          <span className={`copy-action ${copied === "code" ? "done" : ""}`}>
            {copied === "code" ? <IconCheck size={20} /> : <IconCopy size={20} />}
            <span className="visually-hidden">{t(copied === "code" ? "common.copied" : "host.copyCode")}</span>
          </span>
        </button>
        {!code && host.server.state === "disconnected" && <p className="field-error">{problemText(host.server.reason)}</p>}
      </div>
      {host.pairingLocked ? (
        <div className="alert warn" role="alert">
          <IconWarn size={16} />
          <span className="alert-text">{t("host.pairingLocked")}</span>
          <button className="ghost-btn small" onClick={() => hostAction({ cmd: "newPairing" })}>
            {t("host.pairingLockedAction")}
          </button>
        </div>
      ) : pairing && (
        <div className="pairing-row">
          <div className="code-label">
            <span>{t("host.pairing")}</span><span className="field-hint">{t("host.pairingHint")}</span>
          </div>
          <div className="pairing-actions">
            <PairingCode value={pairing} />
            <button className="icon-btn" title={t("host.copyPairing")} aria-label={t("host.copyPairing")} onClick={() => copy("pairing")}>
              {copied === "pairing" ? <IconCheck size={20} /> : <IconCopy size={20} />}
            </button>
            <button className="icon-btn" title={t("host.newPairing")} aria-label={t("host.newPairing")}
              onClick={() => hostAction({ cmd: "newPairing" })}><IconRefresh size={20} /></button>
          </div>
        </div>
      )}
      <span role="status" className={copied === "failed" ? "field-error" : "visually-hidden"}>
        {copied && t(copied === "failed" ? "common.copyFailed" : "common.copied")}
      </span>
    </div>
  );
}
/** 控制者和断开操作始终放在本机控制码上方，避免被长权限提示挤到屏幕外。 */
function Controllers({ host }: { host: HostState }) {
  const t = useT();
  const list = host.controllers;
  return (
    <div className="controllers" role="status">
      <div className="controllers-head">
        <span className="dot live-ring" />
        <span className="controllers-title">{t("host.controlledBy", { n: list.length })}</span>
        <button className="danger-ghost small" onClick={() => hostAction({ cmd: "kickAll" })}>
          {t("host.kickAll")}
        </button>
      </div>
      <ul className="controller-list">
        {list.map((c) => (
          <li key={c.id} className="controller">
            <span className="avatar small">{(c.name || "?").slice(0, 1).toUpperCase()}</span>
            <span className="controller-meta">
              <span className="controller-name">
                <span className="ellipsis">{c.name || t("host.unknownDevice")}</span>
                {c.terminal && <span className="badge">{t("host.viaTerminal")}</span>}
                {c.application && <span className="badge">{t("connect.application")}</span>}
                {c.extension && <span className="badge">{t("connect.extension")}</span>}
                {c.viewOnly && <span className="badge">{t("connect.viewOnly")}</span>}
              </span>
              <span className="controller-sub">
                {c.ip}
                {c.safety && (
                  <span title={t("host.safetyHint")}>
                    {" · "}
                    {t("host.safety", { code: c.safety })}
                  </span>
                )}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
