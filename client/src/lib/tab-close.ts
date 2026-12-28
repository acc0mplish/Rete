import { useSyncExternalStore } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import { moduleUiRegistration } from "../modules/ui-registry";
import { closeTab } from "./actions";
import { api } from "./api";
import { isDesktop, store, type Session } from "./store";

export function tabsEnabled(): boolean {
  if (import.meta.env.VITE_RETE_TABS !== "1") return false;
  if (BUILD_PROFILE !== "full" && BUILD_PROFILE !== "controller") return false;
  const owner = api.kind === "web" ? "console.web" : "core.ui-shell";
  return !EXCLUDED_MODULE_IDS.includes(owner) && moduleUiRegistration(owner)?.manifest.defaultEnabled === true;
}

const listeners = /* @__PURE__ */ new Set<() => void>();
let pending: { target: Session; unsubscribe: () => void; resolving: boolean } | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) listener();
}

function clearPending() {
  if (!pending) return;
  const { unsubscribe } = pending;
  pending = null;
  unsubscribe();
  notify();
}

function isCurrent(target: Session, state = store.get()): boolean {
  return state.sessions.find((session) => session.id === target.id) === target;
}

function getSnapshot(): Session | null {
  const state = store.get();
  return pending && !state.confirm && isCurrent(pending.target, state) ? pending.target : null;
}

export function useTabClose(): Session | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

function isLastGridDesktop(target: Session, state: ReturnType<typeof store.get>): boolean {
  return state.view === "grid" && isDesktop(target) &&
    !state.sessions.some((session) =>
      session !== target && isDesktop(session) && !state.parkedTabs.includes(session));
}

export function requestTabClose(target: Session): void {
  const state = store.get();
  if (!tabsEnabled() || pending || state.confirm || !isCurrent(target, state)) return;
  if (globalThis.document?.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"]')) return;

  if (target.state === "closed") {
    if (isLastGridDesktop(target, state)) store.setView("home");
    if (!pending && !store.get().confirm && isCurrent(target)) closeTab(target.id);
    return;
  }

  const unsubscribe = store.subscribe(() => {
    if (!getSnapshot()) clearPending();
  });
  pending = { target, unsubscribe, resolving: false };
  notify();
}

export function resolveTabClose(target: Session, choice: "cancel" | "keep" | "disconnect"): void {
  const request = pending;
  if (!request || request.target !== target || request.resolving) return;
  request.resolving = true;
  try {
    if (choice === "cancel" || getSnapshot() !== target) return;
    if (choice === "keep") {
      if (tabsEnabled()) store.parkTab(target);
      return;
    }

    const state = store.get();
    if (state.view === target.id || isLastGridDesktop(target, state)) {
      store.setView("home");
    }
    // Store listeners run during navigation and can replace the session or open a confirm.
    if (pending === request && getSnapshot() === target) closeTab(target.id);
  } finally {
    if (pending === request) clearPending();
  }
}
