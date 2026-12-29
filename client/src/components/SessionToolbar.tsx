import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { useT } from "../lib/i18n";
import type { SessionPowerOwner } from "../lib/session-power-binding";
import { store, useStore } from "../lib/store";
import { TOOLBAR_EDGES, watchToolbarEdge } from "../lib/toolbar";
import { useLocalToolEnabled } from "../modules/local-tools";
import { IconExpand, IconShrink, IconToolbar } from "./Icons";
import { Popover } from "./Popover";
import { useToolbarPreferences } from "./ToolbarPreferences";
const LocalPower = import.meta.env.VITE_RETE_LOCAL_POWER === "1" ? lazy(() => import("./LocalPower")) : null;
const SessionPowerControl = import.meta.env.VITE_RETE_LOCAL_POWER === "1"
  ? lazy(() => import("./SessionPowerControl"))
  : null;
const KeystrokeDisplay = import.meta.env.VITE_RETE_KEYSTROKE === "1"
  ? lazy(() => import("./KeystrokeDisplay"))
  : null;
const TextSend = import.meta.env.VITE_RETE_TEXT_SEND === "1" && import.meta.env.VITE_RETE_TEXT_SEND_POLICY === "allow"
  ? lazy(() => import("./TextSend"))
  : null;
/** 桌面、终端和单独窗口共用。只有网页版的应用弹窗从顶部唤出工具栏。 */
export function SessionToolbar({ fullscreen, popout = false, application = false, powerOwner, children }: {
  fullscreen: boolean;
  popout?: boolean;
  application?: boolean;
  powerOwner?: SessionPowerOwner;
  children: ReactNode;
}) {
  const edge = useStore((st) => fullscreen ? st.toolbarEdge : application ? "top" : undefined);
  const preferences = useToolbarPreferences(api.kind, fullscreen);
  const powerStateEnabled = useLocalToolEnabled("ui.power-state");
  const binding = SessionPowerControl && powerStateEnabled && !popout && !application ? powerOwner?.binding : undefined;
  const controller = binding && powerOwner ? binding.controllerFor(powerOwner.session) : undefined;
  const pinned = fullscreen && preferences?.autoHide === false;
  const bar = useRef<HTMLElement>(null);
  // 在全屏中切换连接时鼠标还在工具栏上，先显示新工具栏。
  const [revealed, setRevealed] = useState(!!edge);
  useEffect(() => {
    if (!edge) {
      setRevealed(false);
      return;
    }
    if (pinned) {
      setRevealed(true);
      return;
    }
    return watchToolbarEdge(bar.current!, edge, setRevealed);
  }, [edge, pinned]);
  const classes = [popout ? "popout-bar" : "toolbar"];
  if (edge) classes.push("floating-bar");
  if (edge === "left" || edge === "right") classes.push("side-bar");
  if (pinned || revealed) classes.push("revealed");
  return (
    <>
      {edge && !pinned && <div className="hot-edge" data-edge={edge} />}
      <header ref={bar} className={classes.join(" ")} data-edge={edge}>
        {children}
        {TextSend && !popout && !application && (
          <Suspense fallback={null}><TextSend toolbar={bar} /></Suspense>
        )}
        {KeystrokeDisplay && !popout && !application && (
          <Suspense fallback={null}><KeystrokeDisplay toolbar={bar} /></Suspense>
        )}
        {SessionPowerControl && binding && controller && (
          <Suspense key={binding.id} fallback={null}><SessionPowerControl controller={controller} /></Suspense>
        )}
        {LocalPower && powerStateEnabled && (
          <Suspense fallback={null}><LocalPower toolbar={bar} /></Suspense>
        )}
      </header>
    </>
  );
}

/** 设置页和全屏中的快捷菜单都改本机的同一份偏好。 */
export function ToolbarPositionPicker({ onPick }: { onPick?: () => void }) {
  const t = useT();
  const current = useStore((st) => st.toolbarEdge);
  return (
    <div className="segmented" role="group" aria-label={t("toolbar.position")}>
      {TOOLBAR_EDGES.map((edge) => (
        <button
          type="button"
          key={edge}
          className={current === edge ? "active" : ""}
          aria-pressed={current === edge}
          onClick={() => {
            store.setToolbarEdge(edge);
            onPick?.();
          }}
        >
          {t(`toolbar.${edge}`)}
        </button>
      ))}
    </div>
  );
}

/** 全屏时，位置选择和退出全屏始终排在一起。选完位置后把焦点还给原来的画面或终端。 */
export function FullscreenControls({ fullscreen, target, onToggle }: {
  fullscreen: boolean;
  target: { focus(): void };
  onToggle: () => void;
}) {
  const t = useT();
  const label = t(fullscreen ? "session.exitFullscreen" : "session.fullscreen");
  return (
    <div className="fullscreen-controls">
      {fullscreen && <ToolbarPositionButton target={target} />}
      <button
        type="button"
        className={`tb-btn icon ${fullscreen ? "on" : ""}`}
        title={label}
        aria-label={label}
        onClick={onToggle}
      >
        {fullscreen ? <IconShrink size={17} /> : <IconExpand size={17} />}
      </button>
    </div>
  );
}

function ToolbarPositionButton({ target }: { target: { focus(): void } }) {
  const t = useT();
  const edge = useStore((st) => st.toolbarEdge);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => {
    setOpen(false);
    target.focus();
  }, [target]);
  return (
    <div className="menu-anchor">
      <button
        type="button"
        className="tb-btn icon"
        title={t("toolbar.position")}
        aria-label={t("toolbar.position")}
        aria-expanded={open}
        onClick={() => open ? close() : setOpen(true)}
      >
        <IconToolbar size={18} edge={edge} />
      </button>
      {open && (
        <Popover className="toolbar-position" onClose={close}>
          <div className="pop-title">{t("toolbar.position")}</div>
          <ToolbarPositionPicker onPick={close} />
        </Popover>
      )}
    </div>
  );
}
