import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { api } from "../lib/api";
import { useLang, useT } from "../lib/i18n";
import type { SessionPowerOwner as LegacyPowerOwner } from "../lib/session-power-binding";
import type { SessionPowerOwner } from "../lib/session-power-owner";
import type { SessionPowerController } from "../lib/session-power";
import { isActiveSessionPowerSession } from "../lib/session-power-scope";
import powerControlStyles from "./sessionPowerControl.css?inline";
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
const SessionPower = import.meta.env.VITE_RETE_LOCAL_POWER === "1" ? lazy(() => import("./SessionPower")) : null;
const noBinding = () => null;
const noSubscription = () => () => {};
const sessionRedesign = import.meta.env.VITE_RETE_REDESIGN === "1";

function OwnedPowerControl({ controller }: { controller: SessionPowerController }) {
  const lang = useLang();
  const label = lang === "en" ? "Remote host power" : "\uc6d0\uaca9 \ud638\uc2a4\ud2b8 \uc804\uc6d0";
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => {
    const trigger = button.current;
    if (trigger?.parentElement?.contains(trigger.ownerDocument.activeElement)) trigger.focus();
    setOpen(false);
  }, []);
  return (
    <div className="menu-anchor session-power-control" data-power-scope="remote">
      <style>{powerControlStyles}</style>
      <button ref={button} className="session-power-trigger" type="button"
        aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}>
        {label}
      </button>
      {open && SessionPower && (
        <Popover className="session-power-popover" onClose={close}>
          <div id={id}><Suspense fallback={null}><SessionPower controller={controller} /></Suspense></div>
        </Popover>
      )}
    </div>
  );
}

const KeystrokeDisplay = import.meta.env.VITE_RETE_KEYSTROKE === "1"
  ? lazy(() => import("./KeystrokeDisplay"))
  : null;
const TextSend = import.meta.env.VITE_RETE_TEXT_SEND === "1" && import.meta.env.VITE_RETE_TEXT_SEND_POLICY === "allow"
  ? lazy(() => import("./TextSend"))
  : null;
/** Shared by desktop, terminal and pop-out windows. Only the web app dialog reveals the toolbar from the top. */
export function SessionToolbar({ fullscreen, popout = false, application = false, powerOwner, sessionPower, children }: {
  fullscreen: boolean;
  popout?: boolean;
  application?: boolean;
  powerOwner?: LegacyPowerOwner;
  sessionPower?: { session: object } & (
    { owner: SessionPowerOwner; binding?: never } | { owner?: never; binding?: LegacyPowerOwner["binding"] }
  );
  children: ReactNode;
}) {
  const edge = useStore((st) => fullscreen ? st.toolbarEdge : application ? "top" : undefined);
  const preferences = useToolbarPreferences(api.kind, fullscreen);
  const powerStateEnabled = useLocalToolEnabled("ui.power-state");
  const owner = sessionPower?.owner;
  const currentBinding = useSyncExternalStore(owner?.subscribe ?? noSubscription, owner?.getSnapshot ?? noBinding);
  const ownedBinding = currentBinding;
  const powerVisible = powerStateEnabled && !popout && !application;
  const direct = sessionPower ?? powerOwner;
  // Never keep remote host controls for a supplied session that is explicitly not live.
  const remoteSessionActive = isActiveSessionPowerSession(sessionPower?.session ?? powerOwner?.session);
  const binding = powerVisible && remoteSessionActive && !owner ? direct?.binding : undefined;
  const controller = binding && direct ? binding.controllerFor(direct.session) : undefined;
  const ownedController = powerVisible && remoteSessionActive && sessionPower ? ownedBinding?.controllerFor(sessionPower.session) : undefined;
  const pinned = fullscreen && preferences?.autoHide === false;
  const bar = useRef<HTMLElement>(null);
  // When switching sessions in fullscreen the pointer is still over the toolbar, so show the new toolbar first.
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
  if (sessionRedesign && !popout && !application) classes.push("rete-redesign-bar");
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
        {SessionPower && ownedBinding && ownedController && (
          <OwnedPowerControl key={ownedBinding.id} controller={ownedController} />
        )}
        {LocalPower && powerStateEnabled && (
          <Suspense fallback={null}><LocalPower toolbar={bar} /></Suspense>
        )}
      </header>
    </>
  );
}

/** The settings page and the fullscreen quick menu both update the same local preference. */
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

/** In fullscreen, position selection and exit fullscreen stay side by side. After picking a position, focus returns to the canvas or terminal. */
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
