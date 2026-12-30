// 标签栏：也是无边框窗口的标题栏。
//
// [主页] [多屏总览] [会话标签…] [+]  ……空白（拖动窗口 / 双击最大化）……  [正在被控制] [服务器状态] [设置] [— □ ×]
//
// 主页一直在最左边、不能关：本机的控制码和连接别的设备都在那里。连上一台就多一个标签，和浏览器一样：按下就切换、
// 拖动排序、中键关闭、关掉当前标签后显示右边的。设置不是标签，齿轮按钮打开 / 关上它。
// macOS 上最左边是系统的红绿灯按钮，右边没有窗口按钮。
// 空白处靠 Tauri 的 data-tauri-drag-region="deep" 拖动窗口：可交互的按钮不会触发拖动。
import { useContext, useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api } from "../lib/api";
import { closeTab, fmtCode } from "../lib/actions";
import { FALLBACK_PRODUCT_NAME } from "../lib/app-info";
import { brandDisplayName } from "../lib/branding";
import { useLang, useT } from "../lib/i18n";
import { sessionStateText } from "../lib/messages";
import { NATIVE_WINDOW_BUTTONS } from "../lib/platform";
import {
  controlledBy,
  isDesktop,
  serverStatus,
  showGrid,
  store,
  useSession,
  useSessionTitle,
  useStore,
  visibleRelay,
  type Session,
} from "../lib/store";
import { requestTabClose, tabsEnabled } from "../lib/tab-close";
import {
  IconClose,
  IconEye,
  IconGrid,
  IconPlus,
  IconMonitor,
  IconSettings,
  IconTerminal,
  IconAppWindow,
  IconExtension,
  IconWarn,
  IconWinClose,
  IconWinMaximize,
  IconWinMinimize,
  IconWinRestore,
} from "./Icons";
import { AppLockContext } from "./AppLockBoundary";
import { useGlassNav } from "./LiquidGlass";
import { Logo } from "./Logo";
import { ParkedTabsButton } from "./ParkedTabs";
import { tabCloseText, tabConnectionState } from "./TabCloseDialog";
import "./reteTitle.css";

type ParkedTabsProps = { onOpenParkedTabs?: (targets: readonly Session[]) => void };

/** Opt-in visual refresh; all existing title bar actions stay unchanged. */
const RETE_REDESIGN = import.meta.env.VITE_RETE_REDESIGN === "1";

/** Only the refreshed bar's own accessible label needs new copy. i18n already resolves the
 * standalone/browser locale from navigator.language and reacts to the saved language switch. */
function titleBarLabel(lang: ReturnType<typeof useLang>): string {
  const productName = brandDisplayName(FALLBACK_PRODUCT_NAME);
  return lang === "ko" ? `${productName} 창 및 탭` : `${productName} window and tabs`;
}

/** Lucide-style home glyph for the refreshed bar's home tab (kept local so no icon
 * export has to change for the opt-in refresh). */
function HomeGlyph() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
      aria-hidden="true"
    >
      <path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
    </svg>
  );
}

export function TitleBar({ onOpenParkedTabs }: ParkedTabsProps) {
  const lang = useLang();
  const redesigned = RETE_REDESIGN ? "rete-titlebar" : "";
  return (
    <header
      className={`titlebar ${NATIVE_WINDOW_BUTTONS ? "native-buttons" : ""} ${redesigned}`}
      aria-label={RETE_REDESIGN ? titleBarLabel(lang) : undefined}
      data-tauri-drag-region="deep"
    >
      <TabStrip onOpenParkedTabs={onOpenParkedTabs} />
      <div className="title-actions">
        <ControlledIndicator />
        <ServerIndicator />
        <LockButton />
        <SettingsButton />
      </div>
      {api.frame && !NATIVE_WINDOW_BUTTONS && <WindowButtons />}
    </header>
  );
}

// ───────────────────────── 标签 ─────────────────────────

/** 拖动多远才算拖动（不然就只是点一下） */
const DRAG_THRESHOLD = 4;

function revealActiveTab(strip: HTMLElement) {
  if (strip.querySelector(".tab.dragging")) return;
  const active = strip.querySelector(".tab.active");
  if (!active) return;
  const left = strip.getBoundingClientRect().left + strip.clientLeft;
  const right = left + strip.clientWidth;
  const bounds = active.getBoundingClientRect();
  if (bounds.left < left || bounds.width > strip.clientWidth) {
    strip.scrollLeft += bounds.left - left;
  } else if (bounds.right > right) {
    strip.scrollLeft += bounds.right - right;
  }
}

function TabStrip({ onOpenParkedTabs }: ParkedTabsProps) {
  const t = useT();
  const allSessions = useStore((s) => s.sessions);
  const closeEnabled = useTabCloseEnabled();
  const parkedTabs = useParkedTabs();
  const relaysByCode = new Map<string, Set<string>>();
  const openRelays = new Set<string>();
  if (closeEnabled) {
    for (const { code, server } of allSessions) {
      const relays = relaysByCode.get(code) ?? new Set<string>();
      relays.add(server);
      relaysByCode.set(code, relays);
      openRelays.add(server);
    }
  }
  const relayOrdinals = new Map([...openRelays].sort().map((relay, index) => [relay, index + 1] as const));
  const sessions = import.meta.env.VITE_RETE_TABS === "1" && parkedTabs.length > 0
    ? allSessions.filter((session) => !parkedTabs.includes(session))
    : allSessions;
  const desktopCount = sessions.filter(isDesktop).length;
  const view = useStore((s) => s.view);
  const grid = useStore(showGrid);
  const web = api.kind === "web";
  const newTip = t(web ? "connect.title" : "tabs.newTip");
  const strip = useGlassNav(view);
  const tabOrder = closeEnabled ? JSON.stringify(sessions.map(({ id }) => id)) : undefined;

  // 标签放不下时可以用滚轮横向滚动；切换后把当前标签滚到看得见的地方
  useEffect(() => {
    const el = strip.current!;
    const wheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    if (!closeEnabled) {
      el.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    revealActiveTab(el);
    if (typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      revealActiveTab(el);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [view, sessions.length, closeEnabled, tabOrder]);

  /** 按下会话标签：切过去，按住拖动就排序 */
  const press = (e: ReactPointerEvent<HTMLElement>, id: string) => {
    if (e.button !== 0) return;
    store.setView(id);
    const el = e.currentTarget;
    let startX = e.clientX;
    let dragging = false;
    const move = (ev: PointerEvent) => {
      if (!el.isConnected) return up();
      let dx = ev.clientX - startX;
      if (!dragging) {
        if (Math.abs(dx) < DRAG_THRESHOLD) return;
        dragging = true;
        el.classList.add("dragging");
      }
      // 越过相邻标签的一半就交换位置。offsetLeft 不受 transform 影响，是标签本来的位置
      const tabs = [...el.parentElement!.querySelectorAll<HTMLElement>(".tab[data-session]")];
      const i = tabs.indexOf(el);
      const next = tabs[i + 1];
      const prev = tabs[i - 1];
      if (next) {
        const shift = next.offsetLeft + next.offsetWidth - (el.offsetLeft + el.offsetWidth);
        if (dx > shift / 2) {
          store.move(id, i + 1);
          startX += shift;
          dx -= shift;
        }
      }
      if (prev) {
        const shift = el.offsetLeft - prev.offsetLeft;
        if (dx < -shift / 2) {
          store.move(id, i - 1);
          startX -= shift;
          dx += shift;
        }
      }
      // 不拖出标签栏
      const first = tabs[0];
      const last = tabs[tabs.length - 1];
      const min = first.offsetLeft - el.offsetLeft;
      const max = last.offsetLeft + last.offsetWidth - (el.offsetLeft + el.offsetWidth);
      el.style.transform = `translateX(${Math.max(min, Math.min(max, dx))}px)`;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      el.style.transform = "";
      el.classList.remove("dragging");
      if (dragging && closeEnabled && strip.current) revealActiveTab(strip.current);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  return (
    <nav className="tabstrip" ref={strip} aria-label={t("tabs.label")}>
      <span className="brand" title={web ? `${brandDisplayName(FALLBACK_PRODUCT_NAME)} · ${t("tabs.web")}` : brandDisplayName(FALLBACK_PRODUCT_NAME)}>
        <Logo size={RETE_REDESIGN ? 20 : 24} />
        {RETE_REDESIGN && <span className="brand-word">{brandDisplayName(FALLBACK_PRODUCT_NAME)}</span>}
      </span>
      <button
        type="button"
        aria-current={view === "home" ? "page" : undefined}
        className={`tab home-tab ${view === "home" ? "active" : ""}`}
        title={t(web ? "tabs.home" : "tabs.homeTip")}
        onMouseDown={keepFocus}
        onClick={store.goHome}
      >
        {RETE_REDESIGN && (
          <span className="tab-icon" aria-hidden="true">
            <HomeGlyph />
          </span>
        )}
        <span className="tab-title">{t("tabs.home")}</span>
      </button>
      {grid && (
        <button
          type="button"
          aria-current={view === "grid" ? "page" : undefined}
          aria-label={`${t("tabs.grid")} ${desktopCount}`}
          className={`tab pinned ${view === "grid" ? "active" : ""}`}
          title={t("tabs.grid")}
          onMouseDown={keepFocus}
          onClick={() => store.setView("grid")}
        >
          <IconGrid size={17} />
          <span className="tab-count">{desktopCount}</span>
        </button>
      )}
      {import.meta.env.VITE_RETE_TABS === "1" && onOpenParkedTabs && parkedTabs.length > 0 && (
        <ParkedTabsButton count={parkedTabs.length} onOpen={onOpenParkedTabs} />
      )}
      {sessions.length > 0 && <span className="tab-divider" aria-hidden />}
      {sessions.map((s) => (
        <SessionTab
          key={s.id}
          s={s}
          active={view === s.id}
          closeEnabled={closeEnabled}
          relayOrdinal={(relaysByCode.get(s.code)?.size ?? 0) > 1 ? relayOrdinals.get(s.server) : undefined}
          onPress={press}
        />
      ))}
      {sessions.length > 0 && (
        <button type="button" className="tab-add" title={newTip} aria-label={newTip} onMouseDown={keepFocus} onClick={store.goHome}>
          <IconPlus size={18} />
        </button>
      )}
    </nav>
  );
}

const BUSY = new Set(["connecting", "reconnecting"]);
const useTabCloseEnabled = import.meta.env.VITE_RETE_TABS === "1"
  ? () => useStore(tabsEnabled)
  : () => false;

const noParkedTabs: readonly Session[] = [];
const useParkedTabs = import.meta.env.VITE_RETE_TABS === "1"
  ? () => useStore((state) => tabsEnabled() ? state.parkedTabs : noParkedTabs)
  : () => noParkedTabs;

function SessionTab({
  s,
  active,
  closeEnabled,
  relayOrdinal,
  onPress,
}: {
  s: Session;
  active: boolean;
  closeEnabled: boolean;
  relayOrdinal?: number;
  onPress: (e: ReactPointerEvent<HTMLElement>, id: string) => void;
}) {
  const t = useT();
  useSession(s);
  const name = useSessionTitle(s);
  const terminal = s.kind === "terminal";
  const app = !terminal && s.application;
  const tabName = app ? s.appWindow?.title ?? t("connect.application") : name;
  const mode = t(terminal ? "terminal.label" : `connect.${s.mode}`);
  const multi = useStore((st) => st.servers.length > 1);
  const deviceLabel = `${app && s.appWindow ? `${tabName} · ` : ""}${name} · ${mode} · ${fmtCode(s.code)}`;
  const closeLabel = multi ? `${deviceLabel} · ${s.server}` : deviceLabel;
  const relayNumber = relayOrdinal === undefined ? undefined : `#${relayOrdinal}`;
  const label = relayNumber
    ? `${deviceLabel} · ${t("server.title")} ${relayNumber} (${s.server})`
    : closeLabel;
  const activeDetails = import.meta.env.VITE_RETE_TABS === "1" && closeEnabled && active;
  const connectionState = activeDetails ? tabConnectionState(s) : undefined;
  const closeTitle = import.meta.env.VITE_RETE_TABS === "1" && closeEnabled
    ? tabCloseText().title
    : t(terminal ? "terminal.disconnect" : api.kind === "web" ? "session.disconnect" : "tabs.closeSession");
  const status = sessionStateText(s);
  function requestClose() {
    if (import.meta.env.VITE_RETE_TABS === "1" && tabsEnabled()) requestTabClose(s);
    else closeTab(s.id);
  }
  return (
    <div
      data-session={s.id}
      className={`tab ${active ? "active" : ""} ${s.state} ${terminal ? "terminal" : ""}`}
      title={`${label}\n${status}`}
      data-tauri-drag-region="false"
      onPointerDown={(e) => onPress(e, s.id)}
      onMouseDown={keepFocus}
      onAuxClick={(e) => {
        // 中键点标签 = 关闭（并且不出现中键自动滚动）
        if (e.button !== 1) return;
        if (import.meta.env.VITE_RETE_TABS === "1" && closeEnabled) e.preventDefault();
        requestClose();
      }}
    >
      <button
        type="button"
        className="tab-select"
        aria-label={connectionState ? `${label} · ${connectionState}` : label}
        aria-current={active ? "page" : undefined}
        onClick={(e) => { if (e.detail === 0) store.setView(s.id); }}
      >
        <span className="tab-icon">
          {BUSY.has(s.state) ? (
            <span className="spinner tiny" />
          ) : s.state === "closed" ? (
            <IconWarn size={14} className="tab-warn" />
          ) : terminal ? (
            // 终端标签：用终端的图标，和同一台电脑的桌面标签区分开
            <IconTerminal size={18} className={`tab-term ${s.state}`} />
          ) : app ? (
            <IconAppWindow size={18} className={`tab-term ${s.state}`} />
          ) : s.extension ? (
            <IconExtension size={18} className={`tab-term ${s.state}`} />
          ) : s.viewOnly ? (
            <IconEye size={18} className={`tab-term ${s.state}`} />
          ) : (
            <IconMonitor size={18} className={`tab-term ${s.state}`} />
          )}
        </span>
        <span className="tab-title">{tabName}</span>
        {(activeDetails || relayNumber) && (
          <span className="tab-close-device" aria-hidden="true">
            {activeDetails && fmtCode(s.code)}
            {activeDetails && <span className="tab-active-state"> · {connectionState}</span>}
            {activeDetails && relayNumber ? " · " : null}
            {relayNumber}
          </span>
        )}
      </button>
      <button
        type="button"
        className="tab-close"
        title={closeTitle}
        aria-label={`${closeTitle} ${closeLabel}`}
        // 不要触发标签的切换和拖动
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={keepFocus}
        onClick={requestClose}
      >
        <IconClose size={14} />
      </button>
    </div>
  );
}

/**
 * 按下标签栏里的东西时不要改变焦点。标签在 pointerdown 时就切换了，新页面会把焦点放到远程画面 / 控制码输入框，
 * 之后 mousedown 的默认行为又会把焦点移走（移到 body），按键就到不了远程电脑了
 */
const keepFocus = (e: React.MouseEvent) => e.preventDefault();

// ───────────────────────── 右侧 ─────────────────────────

/** 有人在控制本机（桌面版）：一直提醒着，点一下回主页看是谁、断开他们 */
function ControlledIndicator() {
  const t = useT();
  const n = useStore(controlledBy);
  const watching = useStore((s) => s.host?.controllers.every((c) => c.viewOnly));
  if (n === 0) return null;
  return (
    <button
      className="pill-btn warn"
      title={t("host.controlledBy", { n })}
      onMouseDown={keepFocus}
      onClick={() => {
        store.setView("home");
        requestAnimationFrame(() => document.querySelector(".controllers")?.scrollIntoView({ block: "nearest" }));
      }}
    >
      <span className="dot live-ring" />
      <span className="pill-text">{t(watching ? "tabs.watched" : "tabs.controlled")}</span>
      {n > 1 && <span className="pill-count">{n}</span>}
    </button>
  );
}

/** 始终同时显示指示灯和连接状态，点击直达服务器设置。 */
function ServerIndicator() {
  const t = useT();
  const relay = useStore(visibleRelay);
  const status = serverStatus(relay);
  const multi = useStore((s) => s.servers.length > 1);
  const label = `${t("server.title")} · ${t(`server.${relay.status.state}`)} · ${relay.server}`;
  return (
    <button
      className={`pill-btn server ${status} ${relay.status.state === "connecting" ? "trying" : ""}`}
      title={label}
      aria-label={label}
      onMouseDown={keepFocus}
      onClick={() => store.openSettings("server")}
    >
      <span className="dot" />
      {multi && <span className="relay-name ellipsis">{relay.name || relay.server}</span>}
      <span className="pill-text">{t(`server.short.${status}`)}</span>
    </button>
  );
}

/** 앱 잠금 / Lock app: only rendered when the app-lock boundary provides a controller. */
function LockButton() {
  const controller = useContext(AppLockContext);
  if (!controller) return null;
  const label = "앱 잠금 (Ctrl+Shift+L) / Lock app (Ctrl+Shift+L)";
  return (
    <button
      type="button"
      className="title-btn"
      data-testid="title-lock"
      title={label}
      aria-label={label}
      onMouseDown={keepFocus}
      onClick={(e) => {
        if (e.isTrusted) controller.hide();
      }}
    >
      <svg
        width={18}
        height={18}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        shapeRendering="geometricPrecision"
        focusable="false"
        aria-hidden="true"
      >
        <rect x="3.75" y="10.75" width="16.5" height="9.5" rx="2" />
        <path d="M7.75 10.75V7.5a4.25 4.25 0 0 1 8.3-1.3" />
      </svg>
    </button>
  );
}

/** 设置：再点一次回到原来的页面。找到了新版本时齿轮上有个小点 */
function SettingsButton() {
  const t = useT();
  const on = useStore((s) => s.view === "settings");
  const update = useStore((s) => (s.update?.enabled && s.update.state === "available" ? s.update.release.version : null));
  const hint = t(api.kind === "web" ? "settings.title" : "tabs.settingsTip");
  const title = update ? `${hint} · ${t("update.badge", { version: update })}` : hint;
  return (
    <button
      className={`title-btn ${on ? "on" : ""}`}
      title={title}
      aria-label={title}
      aria-pressed={on}
      onMouseDown={keepFocus}
      onClick={() => store.openSettings()}
    >
      <IconSettings size={18} />
      {update && <span className="title-dot" />}
    </button>
  );
}

// ───────────────────────── 窗口按钮 ─────────────────────────

function WindowButtons() {
  const t = useT();
  const frame = api.frame!;
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const update = () =>
      void frame.isMaximized().then((m) => {
        setMaximized(m);
        // 没有最大化时 Linux 上画一圈细边框（系统不给无边框窗口画阴影）
        document.documentElement.classList.toggle("maximized", m);
      });
    update();
    return frame.onResized(update);
  }, [frame]);
  return (
    <div className="win-buttons">
      <button type="button" className="win-btn" title={t("window.minimize")} aria-label={t("window.minimize")} onMouseDown={keepFocus} onClick={() => void frame.minimize()}>
        <IconWinMinimize />
      </button>
      <button
        type="button"
        className="win-btn"
        title={maximized ? t("window.restore") : t("window.maximize")}
        aria-label={maximized ? t("window.restore") : t("window.maximize")}
        onMouseDown={keepFocus}
        onClick={() => void frame.toggleMaximize()}
      >
        {maximized ? <IconWinRestore /> : <IconWinMaximize />}
      </button>
      {/* 和系统的关闭按钮一样：有会话时先确认（见 App 里的 onCloseRequested） */}
      <button type="button" className="win-btn close" title={t("window.close")} aria-label={t("window.close")} onClick={() => void frame.close()}>
        <IconWinClose />
      </button>
    </div>
  );
}
