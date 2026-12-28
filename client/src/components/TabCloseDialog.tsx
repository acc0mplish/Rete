import { useLayoutEffect, useRef } from "react";
import { fmtCode } from "../lib/actions";
import { api } from "../lib/api";
import { getLang, t } from "../lib/i18n";
import { sessionStateText } from "../lib/messages";
import { store, useSession, useSessionTitle, useStore, type Session } from "../lib/store";
import { resolveTabClose, useTabClose } from "../lib/tab-close";
import styles from "./tabClose.css?inline";

const copy = {
  en: {
    title: "Close tab",
    name: "Device",
    code: "Device code",
    state: "Connection status",
    live: "Connected",
    keep: "Keep connected",
    keepHint: "Hide this tab and keep its connection open. If this tab is active, go to Home.",
    disconnect: "Disconnect and close",
    disconnectHint: "Disconnect this session and remove its tab.",
    terminalHint: "Disconnect this terminal session and remove its tab. This does not send a command to end the remote terminal process.",
  },
  ko: {
    title: "탭 닫기",
    name: "기기",
    code: "기기 코드",
    state: "연결 상태",
    live: "연결됨",
    keep: "연결 유지",
    keepHint: "연결을 유지한 채 이 탭을 숨깁니다. 현재 탭이면 홈으로 이동합니다.",
    disconnect: "연결 해제 후 닫기",
    disconnectHint: "이 세션의 연결을 해제하고 탭을 닫습니다.",
    terminalHint: "이 터미널 세션의 연결을 해제하고 탭을 닫습니다. 원격 터미널 프로세스 종료 명령은 보내지 않습니다.",
  },
};

export const tabCloseText = () => copy[getLang()];

export function tabConnectionState(session: Session) {
  return session.state === "live" ? tabCloseText().live : sessionStateText(session);
}

type Choice = Parameters<typeof resolveTabClose>[1];

type DialogGuard = {
  panel: HTMLDialogElement;
  disarm: () => void;
  onKey: (event: KeyboardEvent, alreadyHeld: boolean) => void;
};

const dispatchers = new WeakMap<Window, ReturnType<typeof createDispatcher>>();

function createDispatcher(host: Window) {
  const guards = new Set<DialogGuard>();
  const held = new Set<string>();
  function dispatch(event: KeyboardEvent) {
    const code = event.code || event.key;
    const alreadyHeld = held.has(code);
    // Release belongs to the window even if the dialog changed since keydown.
    if (event.type === "keyup") held.delete(code);
    for (const guard of guards) {
      if (!guard.panel.open) continue;
      if (event.type === "keydown") held.add(code);
      event.stopImmediatePropagation();
      guard.onKey(event, alreadyHeld);
      return;
    }
    if (alreadyHeld) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
  function onBlur() {
    // Blur cancels gestures, but only keyup releases a held shortcut.
    for (const guard of guards) guard.disarm();
  }
  host.addEventListener("keydown", dispatch, true);
  host.addEventListener("keyup", dispatch, true);
  host.addEventListener("blur", onBlur);
  return {
    guards,
    dispose() {
      host.removeEventListener("keydown", dispatch, true);
      host.removeEventListener("keyup", dispatch, true);
      host.removeEventListener("blur", onBlur);
      dispatchers.delete(host);
    },
  };
}

export function guardTabCloseKeys(host: Window, panel: HTMLDialogElement, desktop: boolean, cancel: () => void) {
  let armed: { code: string; target: EventTarget | null } | null = null;
  let composing = false;
  const startComposition = () => { composing = true; armed = null; };
  const endComposition = () => { composing = false; };
  const disarm = () => { armed = null; composing = false; };
  const onCancel = (event: Event) => {
    event.preventDefault();
    if (!composing) cancel();
  };

  function onKey(event: KeyboardEvent, alreadyHeld: boolean) {
    const code = event.code || event.key;
    const down = event.type === "keydown";

    const escape = event.key === "Escape";
    const activate = event.key === "Enter" || event.key === " ";
    const modified = event.ctrlKey || event.metaKey;
    const browserShortcut = (desktop && event.key === "F5") ||
      (modified && (desktop || ["w", "tab", "pageup", "pagedown"].includes(event.key.toLowerCase())));
    if (browserShortcut) event.preventDefault();
    if (composing || event.isComposing || event.keyCode === 229 || (activate && (modified || event.altKey))) {
      if (escape || activate) event.preventDefault();
      armed = null;
      return;
    }
    if (escape || activate) event.preventDefault();
    if (!escape && !activate) {
      if (down) armed = null;
      return;
    }
    if (down) {
      if (!alreadyHeld && !event.repeat) armed = { code, target: event.target };
      return;
    }
    const pending = armed;
    armed = null;
    if (event.repeat || !pending || pending.code !== code || pending.target !== event.target) return;
    if (escape) cancel();
    else if (event.target instanceof HTMLButtonElement && panel.contains(event.target)) event.target.click();
  }

  const dispatcher = dispatchers.get(host) ?? createDispatcher(host);
  dispatchers.set(host, dispatcher);
  const guard = { panel, disarm, onKey };
  dispatcher.guards.add(guard);
  panel.addEventListener("compositionstart", startComposition);
  panel.addEventListener("compositionend", endComposition);
  panel.addEventListener("cancel", onCancel);
  return {
    disarm,
    dispose() {
      if (dispatcher.guards.delete(guard) && !dispatcher.guards.size) dispatcher.dispose();
      panel.removeEventListener("compositionstart", startComposition);
      panel.removeEventListener("compositionend", endComposition);
      panel.removeEventListener("cancel", onCancel);
    },
  };
}

export function TabCloseDetails({ target }: { target: Session }) {
  useSession(target);
  const name = useSessionTitle(target);
  const labels = tabCloseText();
  return (
    <dl className="tab-close-details">
      <dt>{labels.name}</dt><dd>{name}</dd>
      <dt>{t("server.title")}</dt><dd>{target.server}</dd>
      <dt>{labels.code}</dt><dd>{fmtCode(target.code)}</dd>
      <dt>{labels.state}</dt><dd>{tabConnectionState(target)}</dd>
    </dl>
  );
}

export function TabCloseDialog() {
  const target = useTabClose();
  const confirm = useStore((state) => state.confirm);
  const panel = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const current = useRef<Session | null>(null);
  const disarm = useRef<(() => void) | null>(null);
  const labels = tabCloseText();

  function choose(choice: Choice) {
    const session = current.current;
    const dialog = panel.current;
    if (!session || !dialog?.open) return;
    const state = store.get();
    current.current = null;
    const latest = state.sessions.find((candidate) => candidate.id === session.id);
    resolveTabClose(session, state.confirm || latest !== session ? "cancel" : choice);
    if (dialog.open) dialog.close();
  }

  useLayoutEffect(() => {
    const dialog = panel.current!;
    const guard = guardTabCloseKeys(window, dialog, api.kind === "desktop", () => choose("cancel"));
    disarm.current = guard.disarm;
    return guard.dispose;
  }, []);

  useLayoutEffect(() => {
    const dialog = panel.current!;
    if (!target) return;
    const state = store.get();
    if (confirm || state.confirm || state.sessions.find((session) => session.id === target.id) !== target) {
      resolveTabClose(target, "cancel");
      return;
    }
    current.current = target;
    dialog.showModal();
    cancelButton.current?.focus();
    return () => {
      disarm.current?.();
      if (current.current === target) {
        current.current = null;
        resolveTabClose(target, "cancel");
      }
      if (dialog.open) dialog.close();
    };
  }, [target, confirm]);

  return (
    <>
      <style>{styles}</style>
      <dialog ref={panel} className="dialog tab-close-dialog" aria-labelledby="tab-close-title"
        data-tauri-drag-region="false"
        onClose={() => {
          if (panel.current?.open || !current.current) return;
          const session = current.current;
          current.current = null;
          resolveTabClose(session, "cancel");
        }}>
        {target && (
          <>
            <h1 id="tab-close-title" className="dialog-title">{labels.title}</h1>
            <TabCloseDetails target={target} />
            <div className="tab-close-choices">
              <button type="button" className="ghost-btn" aria-describedby="tab-close-keep"
                onClick={() => choose("keep")}>{labels.keep}</button>
              <p id="tab-close-keep" className="dialog-body">{labels.keepHint}</p>
              <button type="button" className="danger-btn" aria-describedby="tab-close-disconnect"
                onClick={() => choose("disconnect")}>{labels.disconnect}</button>
              <p id="tab-close-disconnect" className="dialog-body">
                {target.kind === "terminal" ? labels.terminalHint : labels.disconnectHint}
              </p>
            </div>
            <div className="dialog-actions">
              <button type="button" ref={cancelButton} autoFocus className="ghost-btn"
                onClick={() => choose("cancel")}>{t("confirm.cancel")}</button>
            </div>
          </>
        )}
      </dialog>
    </>
  );
}
