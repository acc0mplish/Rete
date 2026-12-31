import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { ConfirmDialog } from "./components/ConfirmDialog";
import { GridView } from "./components/GridView";
import { HomeView } from "./components/HomeView";
import { Popouts } from "./components/PopoutView";
import { SessionView } from "./components/SessionView";
import { SettingsView } from "./components/SettingsView";
import { SplitReturn, type SplitBridge } from "./components/SplitReturn";
import { SplitWorkspace } from "./components/SplitWorkspace";
import { ParkedTabs } from "./components/ParkedTabs";
import { TabCloseDialog } from "./components/TabCloseDialog";
import { TitleBar } from "./components/TitleBar";
import { WallpaperProvider } from "./components/Wallpaper";
import { WebUnsupported, webUnsupported } from "./components/WebUnsupported";
import { allowClose, applyFullscreen, closeTab, loadDevices, reopenLast } from "./lib/actions";
import { api } from "./lib/api";
import { supportedWebDecoders } from "./lib/codec";
import { entitlementView } from "./lib/entitlement";
import { setLang, useLang } from "./lib/i18n";
import type { MinimapApprovalProvider } from "./lib/minimap-session";
import type { RegionCaptureProvider } from "./lib/region-capture-session";
import { composeSessionServices, type SessionServicesProvider } from "./lib/session-services";
import type { SessionFileDropBinding } from "./lib/session-file-drop";
import type { SessionChatLiveBinding } from "./lib/session-chat-surface";
import { markPlatform } from "./lib/platform";
import { isDesktop, observeServer, store, useSession, useStore, type Session } from "./lib/store";
import { requestTabClose, tabsEnabled } from "./lib/tab-close";
import { setEntitlementFallback } from "./lib/theme";
import { watchVisibility } from "./lib/visibility";
import { loadModuleEntry, type TerminalEntry } from "./modules/runtime";
import { useLocalToolEnabled } from "./modules/local-tools";
import { loadSessionChatEntry } from "./modules/session-chat-entry";
markPlatform();
const loadChatHost = loadSessionChatEntry;
const ChatHost = loadChatHost && lazy(() => loadChatHost().then((m) => ({ default: m.SessionChatHost })));
const FileDrop = import.meta.env.VITE_RETE_BROWSER_FILE_DROP === "1"
  ? lazy(() => import("./components/SessionFileDrop")) : null;
const WorkspaceLayout = import.meta.env.VITE_RETE_WORKSPACE_LAYOUT === "1"
  ? lazy(() => import("./components/WorkspaceLayout")) : null;
/** Opt-in text-only desktop chat over an established session (#159). */
const LiveSessionChat = import.meta.env.VITE_RETE_SESSION_CHAT === "1"
  ? lazy(() => import("./components/LiveSessionChat").then((m) => ({ default: m.LiveSessionChat }))) : null;
/** Which side of the opt-in desktop chat this view may show; view-only, terminal and app modes are excluded. */
function liveChatRole(s: Session): "controller" | "host" | "hidden" {
  if (!isDesktop(s)) return "hidden";
  const info = s as { mode?: unknown; appMode?: unknown; app?: unknown };
  if (s.viewOnly || info.appMode === true || info.app === true) return "hidden";
  if (info.mode === "viewOnly" || info.mode === "app" || info.mode === "terminal") return "hidden";
  return s.state === "live" ? "controller" : "hidden";
}
/** 远程终端的标签页（和 xterm.js 一起用到时才加载，见 lib/actions.ts 的 openTerminal） */
const TerminalView = lazy(() => loadModuleEntry<TerminalEntry>("terminal").then((m) => ({ default: m.View })));
type AppContentProps = { sessionChat?: SessionChatLiveBinding; minimapApproval?: MinimapApprovalProvider; browserFileDrop?: SessionFileDropBinding; regionCapture?: RegionCaptureProvider; sessionServices?: SessionServicesProvider; sessionServiceProviders?: readonly SessionServicesProvider[] };
export function App({ children, ...content }: AppContentProps & { children?: ReactNode } = {}) {
  // Keep native close confirmation active even when the lock unmounts the session UI.
  useLayoutEffect(() => api.frame?.onCloseRequested(allowClose), []);
  return children === undefined ? <AppContent {...content} /> : children;
}
export function AppContent(content: AppContentProps = {}) {
  const { sessionServices, sessionServiceProviders } = content;
  const services = useMemo(() => sessionServiceProviders?.length
    ? composeSessionServices(...(sessionServices ? [sessionServices, ...sessionServiceProviders] : sessionServiceProviders))
    : sessionServices, [sessionServices, sessionServiceProviders]);
  const unsupported = import.meta.env.RETE_DESKTOP ? null : webUnsupported();
  return unsupported ? <WebUnsupported reason={unsupported} /> : <Main {...content} sessionServices={services} />;
}

/**
 * 标签页的快捷键（桌面版；网页版里浏览器自己要用这些键）。
 * 正在控制对方时键盘归对方；仅观看时保留本机的标签页快捷键。
 */
function shortcut(e: KeyboardEvent): boolean {
  if (api.kind !== "desktop" || !e.ctrlKey || e.altKey || e.metaKey) return false;
  const st = store.get();
  const active = st.sessions.find((s) => s.id === st.view);
  if (st.confirm || (active?.state === "live" && !(isDesktop(active) && active.viewOnly))) return false;
  const key = e.key.toLowerCase();
  if (e.key === "Tab" || e.key === "PageDown" || e.key === "PageUp") {
    store.cycle(e.shiftKey || e.key === "PageUp" ? -1 : 1);
  } else if (key === "t") {
    if (e.shiftKey) reopenLast();
    else store.goHome();
  } else if (key === "w" && !e.shiftKey) {
    if (import.meta.env.VITE_RETE_TABS === "1" && active && tabsEnabled()) {
      if (!e.repeat) requestTabClose(active);
    } else {
      closeTab(st.view);
    }
  } else if (e.key === "," && !e.shiftKey) {
    store.openSettings();
  } else if (/^Digit[1-9]$/.test(e.code) && !e.shiftKey) {
    store.selectTab(Number(e.code.slice(5)));
  } else {
    return false;
  }
  return true;
}

function Main({ sessionChat, minimapApproval, browserFileDrop, regionCapture, sessionServices }: AppContentProps) {
  const lang = useLang();
  const [parkedTargets, setParkedTargets] = useState<readonly Session[] | null>(null);
  const view = useStore((s) => s.view);
  const sessions = useStore((s) => s.sessions);
  const immersive = useStore((s) => s.immersive);
  const workspaceEnabled = useLocalToolEnabled("ui.workspace");
  useLayoutEffect(() => ChatHost && sessionChat ? sessionChat.mount(window) : undefined, [sessionChat]);
  useEffect(() => {
    const unVisibility = watchVisibility(document, store.setConsoleHidden, api.frame?.visibilityWindow());
    const unLang = api.onLangChanged(setLang);
    let live = true;
    // 设备偏好也就绪后才开放连接：直接输入控制码和点击设备要用同一份防窥和静音设置。
    void Promise.all([api.appInfo(), api.serverSettings?.get().catch((e) => {
      console.warn("can't load relay servers", e);
      return undefined;
    }), loadDevices()]).then(([info, cfg]) => {
      if (!live) return;
      store.configureServers(info, cfg);
      setEntitlementFallback(entitlementView(info), info.brandTheme ?? null);
      setLang(info.lang);
    });
    // Desktop: refresh the offline product-token verdict periodically so an
    // expiry/missing-token transition falls back to the default theme and
    // updates the ui.branding row while the app stays open.
    const entitlementTimer = api.kind === "desktop"
      ? setInterval(() => {
          void api.appInfo().then((info) => {
            if (!live) return;
            store.setEntitlement(info);
            setEntitlementFallback(entitlementView(info), info.brandTheme ?? null);
          }).catch(() => {});
        }, 60_000)
      : null;
    const unServer = observeServer(api);
    // 本机的被控端（桌面版）：主页上的控制码、谁在控制本机，设置里本机的选项
    const unHost = api.host?.onChanged(store.setHost);
    void api.host?.state().then(store.setHost);
    // 自动更新（桌面版）：设置里显示，找到新版本时齿轮上有个小点
    const unUpdate = api.updates?.onChanged(store.setUpdate);
    void api.updates?.status().then(store.setUpdate);
    void supportedWebDecoders().then(store.setWebDecoders);
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      const { view, confirm } = store.get();
      if (api.kind === "web" && (view === "home" || view === "settings" || view === "grid")) return;
      if (view === "home" && !confirm && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        const search = document.querySelector<HTMLInputElement>(".device-search input");
        search?.focus();
        search?.select();
      }
      // 屏蔽 WebView 自带的刷新/查找/打印等快捷键，避免误触
      if (e.key === "F5" || ((e.ctrlKey || e.metaKey) && ["r", "p", "f", "g", "j", "u"].includes(e.key.toLowerCase()))) {
        e.preventDefault();
      } else if (shortcut(e)) {
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKey);
    const noMenu = (e: MouseEvent) => {
      if (api.kind === "web" && ["home", "settings"].includes(store.get().view)) return;
      if (!(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) e.preventDefault();
    };
    window.addEventListener("contextmenu", noMenu);
    // 网页版：关闭或刷新标签页会断开所有会话，先让浏览器确认一下
    const confirmLeave = (e: BeforeUnloadEvent) => {
      if (api.kind === "web" && store.get().sessions.length > 0) e.preventDefault();
    };
    window.addEventListener("beforeunload", confirmLeave);
    // 全屏被系统退出（长按 Esc、系统快捷键……）时同步状态
    const exitImmersive = () => {
      if (store.get().immersive) store.setImmersive(false);
    };
    const onFullscreenChange = () => {
      if (!document.fullscreenElement) exitImmersive();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    const unWinFs = api.onWindowFullscreenExit(exitImmersive);
    return () => {
      unVisibility();
      live = false;
      if (entitlementTimer !== null) clearInterval(entitlementTimer);
      unServer();
      unLang();
      unHost?.();
      unUpdate?.();
      unWinFs();
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("contextmenu", noMenu);
      window.removeEventListener("beforeunload", confirmLeave);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, []);
  // 退出沉浸模式（包括关掉了全屏中的会话、切到了别的页面）时，窗口也退出全屏
  const wasImmersive = useRef(immersive);
  useEffect(() => {
    if (wasImmersive.current && !immersive) void applyFullscreen(false);
    wasImmersive.current = immersive;
  }, [immersive]);
  const active = sessions.find((s) => s.id === view);
  useSession(active);
  const host = useStore((s) => s.host);
  // Normal application views only (Main is the unlocked surface): controller chat for the
  // active live desktop session, otherwise host-side invitations for connected controllers.
  const chatRole = active ? liveChatRole(active) : "host";
  const chatSession = chatRole === "controller" && active && isDesktop(active) ? active : null;
  const chatControllers = chatRole === "host" && host && host.available && host.runtime === "running"
    ? host.controllers : [];
  const showLiveChat = LiveSessionChat !== null && isTauri() && !sessionChat && !immersive &&
    (chatSession !== null || chatControllers.length > 0);
  const [bridge] = useState<SplitBridge>(() => ({ resume: null, active: null, alive: false }));
  useLayoutEffect(() => {
    bridge.alive = true;
    return () => {
      bridge.resume = null;
      bridge.active = null;
      bridge.alive = false;
    };
  }, [bridge]);
  // Clear bridge state when leaving the current terminal via title bar or other tabs (explicit return is cleared of active first by SplitWorkspace itself)
  useLayoutEffect(() => {
    if (bridge.active && bridge.active !== active) {
      bridge.active = null;
      bridge.resume = null;
    }
  }, [active, bridge]);
  const splitReturn = bridge.active === active && active?.kind === "terminal" && view === active.id && bridge.resume?.terminal;
  return (
    <div className={`app ${immersive ? "immersive" : ""}`}>
      <WallpaperProvider visible={!active && !immersive}>
        {!immersive && <TitleBar onOpenParkedTabs={import.meta.env.VITE_RETE_TABS === "1" ? setParkedTargets : undefined} />}
        <SplitReturn.Provider value={bridge}>
          <main className="main">
            {splitReturn && active
              ? <SplitWorkspace terminal lang={lang} activeTerminal={active} onDevices={store.goHome} />
              : renderMainView(view, sessions, active, workspaceEnabled, minimapApproval, browserFileDrop, regionCapture, sessionServices)}
          </main>
        </SplitReturn.Provider>
        {ChatHost && sessionChat && <Suspense fallback={null}><ChatHost binding={sessionChat} lang={lang} /></Suspense>}
      </WallpaperProvider>
      {LiveSessionChat && showLiveChat && (
        <Suspense fallback={null}>
          <LiveSessionChat
            key={chatSession ? `live-chat:${chatSession.id}` : "live-chat:host"}
            lang={lang}
            session={chatSession}
            controllers={chatSession ? [] : chatControllers}
          />
        </Suspense>
      )}
      <ConfirmDialog />
      {import.meta.env.VITE_RETE_TABS === "1" && (
        <>
          <TabCloseDialog />
          <ParkedTabs targets={parkedTargets} setTargets={setParkedTargets} />
        </>
      )}
      {/* 放在单独窗口里的显示器：界面渲染到那些窗口里（portal） */}
      <Popouts />
    </div>
  );
}
function renderMainView(view: string, sessions: Session[], active: Session | undefined, workspaceEnabled: boolean, minimapApproval?: MinimapApprovalProvider, browserFileDrop?: SessionFileDropBinding, regionCapture?: RegionCaptureProvider, sessionServices?: SessionServicesProvider) {
  if (view === "settings") return <SettingsView />;
  if (view === "grid" && sessions.some(isDesktop)) return <GridView />;
  if (active?.kind === "terminal") return <Suspense fallback={null}><TerminalView key={active.id} s={active} /></Suspense>;
  if (active) return <SessionView key={active.id} s={active} minimapApproval={minimapApproval} regionCapture={regionCapture} sessionServices={sessionServices}>
    {FileDrop && api.kind === "web" && browserFileDrop && <Suspense fallback={null}><FileDrop session={active} binding={browserFileDrop} /></Suspense>}
  </SessionView>;
  return <>
    {WorkspaceLayout && workspaceEnabled && <Suspense fallback={null}><WorkspaceLayout home /></Suspense>}
    <HomeView />
  </>;
}
