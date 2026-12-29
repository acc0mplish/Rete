import { restoreDecision } from "./session-visibility";
import { hiddenClosePhase } from "./hidden-close";
import type { Session, store } from "./store";

// Returning a tab to the strip doesn't consume its original access snapshot.
const awaiting = new WeakSet<Session>();
export const awaitingForeground = (target: Session) => awaiting.has(target);
export const restoredToStrip = (target: Session) => awaiting.add(target);
export const forgetRestore = (target: Session) => awaiting.delete(target);

type State = ReturnType<typeof store.get>;

export function canEnter(target: Session, state: State) {
  if (hiddenClosePhase(target)) return false;
  const parkedTabs = awaiting.has(target) ? [target] : state.parkedTabs;
  return restoreDecision(target, { sessions: state.sessions, parkedTabs }).allowed;
}

// Visibility changes can synchronously emit session events. Check again at
// foreground acquisition and before unlocking input on detached surfaces.
export function syncRestoring(target: Session, get: () => State, repark: () => void) {
  const view = get().view;
  const foreground = view === target.id;
  const visible = foreground || (target.kind === "desktop" && get().view === "grid");
  if (visible && !canEnter(target, get())) return repark();
  if (target.kind === "desktop") target.setVisible(visible, get().consoleHidden);
  if (!visible) return target.setForeground(false);
  const valid = () => get().view === view && !get().parkedTabs.includes(target) && canEnter(target, get());
  if (!valid()) return repark();
  target.setForeground(foreground);
  if (!valid()) return repark();
  if (!foreground) return;
  forgetRestore(target);
  target.setTabHidden?.(false);
}
