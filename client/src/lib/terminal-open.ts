import { loadModuleEntry, type TerminalEntry } from "../modules/runtime";
import type { SavedDevice, SessionTarget } from "./api";
import { createTerminalAssignment, type TerminalAssignmentRegistration } from "./terminal-assignment";
import { remember } from "./devices";
import { selectedRelay, store } from "./store";
import type { TerminalSession } from "./terminal";

export type ManagedTerminalOpen = Readonly<{
  server: string;
  code: string;
  assignment: TerminalAssignmentRegistration;
  // Verify the initiating login and its mapping from binding.targetId to this relay and code.
  stillCurrent: () => boolean;
}>;

export const unavailableTerminal = { kind: "terminalUnavailable" } as const;
let nextManagedId = 1;
const claimedWindows = new WeakSet<TerminalAssignmentRegistration["window"]>();

export function prepareManagedTerminal(
  registration: TerminalAssignmentRegistration,
  stillCurrent: () => boolean,
) {
  const current = registration.current;
  if (claimedWindows.has(registration.window)) throw unavailableTerminal;
  const assignment = createTerminalAssignment(`tm${nextManagedId++}`, {
    ...registration,
    current: (scope) => stillCurrent() === true ? current(scope) : null,
  });
  claimedWindows.add(assignment.scope.window);
  return assignment;
}

export async function openLoadedTerminal(
  target: SessionTarget,
  code: string,
  opening: { saved?: SavedDevice; pairing?: string | null; stillCurrent: () => boolean },
  attach: (session: TerminalSession) => void,
  managed?: ReturnType<typeof prepareManagedTerminal>,
) {
  if (managed && !managed.permits()) throw unavailableTerminal;
  const { Session } = await loadModuleEntry<TerminalEntry>("terminal");
  if (!opening.stillCurrent()) return;
  if (managed && !managed.permits()) throw unavailableTerminal;
  const session = new Session(target, code, opening.saved, opening.pairing, managed);
  attach(session);
  await session.open();
  if (managed) {
    await waitForManagedOpen(session);
    if (!managed.permits()) throw unavailableTerminal;
  }
  return session;
}

function waitForManagedOpen(session: TerminalSession) {
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (session.assignmentDenied || session.state !== "live"
        || session.termState === "failed" || session.termState === "exited") {
        unsubscribe();
        reject(unavailableTerminal);
      } else if (session.termState === "open") {
        unsubscribe();
        resolve();
      }
    };
    const unsubscribe = session.subscribe(check);
    check();
  });
}

export function watchManagedOpen(target: SessionTarget, invalidate: () => void) {
  const { draft, view } = store.get();
  const epoch = target.link.transportEpoch;
  let opening = true;
  const current = () => {
    const state = store.get();
    const relay = selectedRelay(state);
    return !state.savingServers && relay?.server === target.server && relay.link === target.link
      && target.link.transportEpoch === epoch && (!opening || (state.draft === draft && state.view === view));
  };
  const stop = store.subscribe(() => { if (!current()) invalidate(); });
  return { current, stop, finish() { opening = false; stop(); } };
}

export function rememberPersonalTerminal(s: TerminalSession, save: (devices: SavedDevice[]) => void) {
  const connected = (session: TerminalSession) => {
    save(remember(store.get().devices, {
      server: session.server, code: session.code, name: session.hostName, os: session.hostOs,
      resume: session.resumeToken, quality: null, hostKey: session.hostKey,
    }, Date.now()));
  };
  if (s.sid !== null) connected(s);
  s.onConnected = connected;
}
