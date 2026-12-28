import { useLayoutEffect, useRef } from "react";
import { api } from "../lib/api";
import { getLang, t } from "../lib/i18n";
import { store, useSession, type Session } from "../lib/store";
import { tabsEnabled, useTabClose } from "../lib/tab-close";
import { guardTabCloseKeys, TabCloseDetails } from "./TabCloseDialog";
import styles from "./parkedTabs.css?inline";

const copy = {
  en: {
    title: "Hidden tabs",
    hint: "Restoring a tab shows it in the tab bar without switching to it.",
    restore: "Restore tab",
    session: "Connection",
  },
  ko: {
    title: "숨긴 탭",
    hint: "복원한 탭은 탭 표시줄에 나타납니다. 현재 화면은 그대로 유지됩니다.",
    restore: "탭 복원",
    session: "연결",
  },
};

export function ParkedTabsButton({ count, onOpen }: {
  count: number;
  onOpen: (targets: readonly Session[]) => void;
}) {
  const label = `${copy[getLang()].title} (${count})`;
  return (
    <button type="button" className="tab pinned parked-tabs-open" data-testid="parked-tabs-open"
      aria-haspopup="dialog" onClick={() => {
        if (!tabsEnabled() || store.get().confirm || document.querySelector("dialog[open]")) return;
        store.goHome();
        const state = store.get();
        if (state.view === "home" && !state.confirm && state.parkedTabs.length) onOpen(state.parkedTabs);
      }}>
      {label}
    </button>
  );
}

export function ParkedTabRow({ target, number, restore }: {
  target: Session;
  number: number;
  restore: (target: Session) => void;
}) {
  useSession(target);
  const labels = copy[getLang()];
  const mode = t(target.kind === "terminal" ? "terminal.label" : `connect.${target.mode}`);
  const title = target.kind !== "terminal" && target.application ? target.appWindow?.title : null;
  const heading = `${labels.session} ${number} · ${mode}`;
  return (
    <li>
      <h2>{heading}</h2>
      {title && <p>{title}</p>}
      <TabCloseDetails target={target} />
      <button type="button" className="ghost-btn" data-testid="parked-tabs-restore"
        aria-label={`${labels.restore} · ${heading}`} onClick={() => restore(target)}>
        {labels.restore}
      </button>
    </li>
  );
}

function canRestore(targets: readonly Session[]) {
  const state = store.get();
  return tabsEnabled() && state.view === "home" && !state.confirm &&
    targets.every((target) => state.parkedTabs.includes(target) &&
      state.sessions.find((session) => session.id === target.id) === target);
}

export function ParkedTabs({ targets, setTargets }: {
  targets: readonly Session[] | null;
  setTargets: (targets: readonly Session[] | null) => void;
}) {
  const labels = copy[getLang()];
  const tabClose = useTabClose();
  const panel = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const disarm = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const dialog = panel.current!;
    const guard = guardTabCloseKeys(window, dialog, api.kind === "desktop", () => {
      dialog.close();
      setTargets(null);
    });
    disarm.current = guard.disarm;
    return guard.dispose;
  }, [setTargets]);

  useLayoutEffect(() => {
    if (!targets) return;
    const dialog = panel.current!;
    if (tabClose || !canRestore(targets) || document.querySelector("dialog[open]")) {
      setTargets(null);
      return;
    }
    dialog.showModal();
    cancelButton.current?.focus();
    const unsubscribe = store.subscribe(() => {
      if (canRestore(targets)) return;
      disarm.current?.();
      if (dialog.open) dialog.close();
      setTargets(null);
    });
    return () => {
      unsubscribe();
      disarm.current?.();
      if (dialog.open) dialog.close();
    };
  }, [targets, setTargets, tabClose]);

  return (
    <>
      <style>{styles}</style>
      <dialog ref={panel} className="dialog parked-tabs-dialog" aria-labelledby="parked-tabs-title"
        aria-describedby="parked-tabs-hint" data-tauri-drag-region="false"
        onClose={() => { if (!panel.current?.open) setTargets(null); }}>
        {targets && (
          <>
            <h1 id="parked-tabs-title" className="dialog-title">{labels.title}</h1>
            <p id="parked-tabs-hint" className="dialog-body">{labels.hint}</p>
            <button type="button" ref={cancelButton} autoFocus className="ghost-btn"
              onClick={() => panel.current?.close()}>{t("confirm.cancel")}</button>
            <ul className="parked-tabs-list">
              {targets.map((target, index) => (
                <ParkedTabRow key={target.id} target={target} number={index + 1} restore={(session) => {
                  if (panel.current?.open && canRestore(targets)) store.restoreTab(session);
                }} />
              ))}
            </ul>
          </>
        )}
      </dialog>
    </>
  );
}
