import { useEffect, useRef, useState, useSyncExternalStore, type PointerEventHandler, type Ref } from "react";
import { canUseHomeTool, homeTools, type HomeTool, type HomeToolContext } from "../lib/home-tools";
import { useLang, useT, type Lang, type MsgKey } from "../lib/i18n";
import { store } from "../lib/store";
import { localToolEnabled, useLocalToolEnabled } from "../modules/local-tools";
import { toolContext } from "./homeToolContext";
import { IconDownload, IconGrid, IconMonitor, IconSearch, IconServer, IconSettings } from "./Icons";
import "./homeQuickTools.css";

const icons = {
  search: IconSearch, grid: IconGrid, general: IconSettings,
  server: IconServer, host: IconMonitor, updates: IconDownload,
} satisfies Record<HomeTool, typeof IconSearch>;

const settingsLabels = {
  general: "settings.general", server: "settings.server", host: "settings.host", updates: "settings.updates",
} satisfies Record<Exclude<HomeTool, "search" | "grid">, MsgKey>;

const renameSelector = ".devices .device-rename";

export function HomeQuickTools() {
  const t = useT();
  const lang = useLang();
  const enabled = useLocalToolEnabled("ui.home");
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const group = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const context = toolContext(state, editing);
  const visible = enabled && homeTools(context).length > 0;

  useEffect(() => {
    if (!visible) return;
    const pane = group.current?.parentElement;
    if (!pane) return;
    const sync = () => setEditing(!!pane.querySelector(renameSelector));
    const observer = new MutationObserver(sync);
    observer.observe(pane, { childList: true, subtree: true });
    sync();
    return () => observer.disconnect();
  }, [visible]);

  const activate = (tool: HomeTool) => {
    const current = store.get();
    const pane = group.current?.parentElement;
    if (!localToolEnabled("ui.home") || !pane || current.selectedServer !== state.selectedServer ||
        !canUseHomeTool(toolContext(current, !!pane.querySelector(renameSelector)), tool)) return;

    if (tool === "search") {
      pane.querySelector<HTMLInputElement>(".devices .device-search input:enabled")?.focus();
    } else if (tool === "grid") {
      store.setView("grid");
    } else {
      store.openSettings(tool);
    }
  };

  if (!visible) return null;
  return (
    <HomeQuickToolsButtons context={context} lang={lang} t={t} group={group} onActivate={activate}
      onPointerDownCapture={(event) => {
        if (event.currentTarget.parentElement?.querySelector(renameSelector)) event.preventDefault();
      }} />
  );
}

export function HomeQuickToolsButtons({ context, lang, t, group, onActivate, onPointerDownCapture }: {
  context: HomeToolContext;
  lang: Lang;
  t: ReturnType<typeof useT>;
  group?: Ref<HTMLDivElement>;
  onActivate: (tool: HomeTool) => void;
  onPointerDownCapture?: PointerEventHandler<HTMLDivElement>;
}) {
  const tools = homeTools(context);
  if (!tools.length) return null;
  return (
    <div className="home-quick-tools" ref={group} role="group"
      aria-label={lang === "ko" ? "빠른 도구" : "Quick tools"} onPointerDownCapture={onPointerDownCapture}>
      {tools.map((tool) => {
        const Icon = icons[tool];
        const label = tool === "search" ? (lang === "ko" ? "기기 검색" : "Find devices")
          : tool === "grid" ? t("tabs.grid") : t(settingsLabels[tool]);
        return (
          <button key={tool} type="button" aria-disabled={context.blocked || undefined}
            tabIndex={context.blocked ? -1 : undefined} onClick={() => onActivate(tool)}>
            <Icon size={17} />
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}
