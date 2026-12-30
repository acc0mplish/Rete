import {
  changeAssignee, checkResume, createOwnership, expireOwnership, freezeBinding, hostEndOwnership,
  revokeOwnership, sameBinding,
  type OwnershipState, type ResumeDenial, type TerminalBinding,
} from "./terminal-ownership.ts";

export type LifecyclePhase = "approved" | "active" | "disconnected" | "resuming" | "terminated";
export type TerminationReason = "terminated" | "expired" | "revoked" | "hostEnded";
export type TerminalWindow = Readonly<{ id: string; epoch: number }>;

export type LifecycleSummary =
  | Readonly<{ kind: "approved"; revision: number; binding: TerminalBinding }>
  | Readonly<{
    kind: "started"; revision: number; binding: TerminalBinding;
    windowId: string; epoch: number; resumed: boolean;
  }>
  | Readonly<{ kind: "ended"; revision: number; binding: TerminalBinding; reason: TerminationReason }>;

export type LifecycleSnapshot = Readonly<{
  phase: LifecyclePhase;
  ownership: OwnershipState;
  pendingResume: boolean;
  endReason: TerminationReason | null;
  summaries: readonly LifecycleSummary[];
}>;

export type ResumeRequestResult = Readonly<{ ok: true; attemptId: symbol }>
  | Readonly<{ ok: false; reason: ResumeDenial | "notDisconnected" | "invalidWindow" }>;

export type ResumeResponse = Readonly<{ accepted: true; resumed: true; window: TerminalWindow }>
  | Readonly<{ accepted: true; resumed: false }>
  | Readonly<{ accepted: false; reason: "stale" }>;

type ActiveWindow = Readonly<{ token: TerminalWindow; revision: number }>;
type PendingResume = Readonly<{ id: symbol; windowId: string; binding: TerminalBinding; revision: number }>;

function validWindowId(windowId: unknown): windowId is string {
  return typeof windowId === "string" && windowId.trim().length > 0;
}

export function createTerminalLifecycle(initialBinding: TerminalBinding) {
  let ownership = createOwnership(initialBinding);
  let phase: LifecyclePhase = "approved";
  let activeWindow: ActiveWindow | null = null;
  let pending: PendingResume | null = null;
  let endReason: TerminationReason | null = null;
  let nextEpoch = 0;
  let summaries: readonly LifecycleSummary[] = Object.freeze([
    Object.freeze({ kind: "approved" as const, revision: ownership.revision, binding: ownership.binding }),
  ]);
  const listeners = new Set<() => void>();

  const readSnapshot = (): LifecycleSnapshot =>
    Object.freeze({ phase, ownership, pendingResume: pending !== null, endReason, summaries });
  let snapshot = readSnapshot();
  const publish = () => {
    snapshot = readSnapshot();
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* Subscriber failure cannot interrupt transitions. */ }
    }
  };
  const record = (entry: LifecycleSummary) => {
    summaries = Object.freeze([...summaries, Object.freeze(entry)]);
  };
  const matchesActive = (token: TerminalWindow | undefined) => {
    const active = activeWindow;
    return !!active && token === active.token;
  };
  const activeMatches = (token: TerminalWindow | undefined) => {
    const active = activeWindow;
    return phase === "active" && matchesActive(token) && !!active
      && ownership.status === "active" && ownership.revision === active.revision;
  };
  const finish = (reason: TerminationReason) => {
    pending = null;
    activeWindow = null;
    phase = "terminated";
    endReason = reason;
    record({ kind: "ended", revision: ownership.revision, binding: ownership.binding, reason });
    publish();
    return true;
  };
  const terminalUpdate = (next: OwnershipState, reason: TerminationReason) => {
    const changed = next !== ownership;
    ownership = next;
    if (phase === "terminated") {
      if (changed) publish();
      return false;
    }
    return finish(reason);
  };

  function permitsAssignment(token: TerminalWindow, binding: TerminalBinding): boolean {
    return activeMatches(token) && checkResume(ownership, binding).allowed;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    start(windowId: string): TerminalWindow | null {
      if (phase !== "approved" || ownership.status !== "active" || !validWindowId(windowId)) return null;
      const epoch = ++nextEpoch;
      const window = Object.freeze({ id: windowId, epoch });
      activeWindow = Object.freeze({ token: window, revision: ownership.revision });
      phase = "active";
      record({
        kind: "started", revision: ownership.revision, binding: ownership.binding,
        windowId, epoch, resumed: false,
      });
      publish();
      return window;
    },
    disconnect(token: TerminalWindow): boolean {
      if (phase !== "active" || !matchesActive(token)) return false;
      activeWindow = null;
      phase = "disconnected";
      publish();
      return true;
    },
    requestResume(windowId: string, binding: TerminalBinding): ResumeRequestResult {
      if (!validWindowId(windowId)) return { ok: false, reason: "invalidWindow" };
      const decision = checkResume(ownership, binding);
      if (!decision.allowed) return { ok: false, reason: decision.reason };
      if (phase !== "disconnected" && phase !== "resuming") return { ok: false, reason: "notDisconnected" };
      const attemptId = Symbol("terminal resume");
      pending = Object.freeze({
        id: attemptId, windowId, binding: freezeBinding(binding), revision: ownership.revision,
      });
      phase = "resuming";
      publish();
      return { ok: true, attemptId };
    },
    receiveResume(attemptId: symbol, granted: boolean): ResumeResponse {
      const current = pending;
      if (!current || current.id !== attemptId || phase !== "resuming"
        || ownership.status !== "active" || ownership.revision !== current.revision
        || !sameBinding(ownership.binding, current.binding)
        || !checkResume(ownership, current.binding).allowed) {
        return { accepted: false, reason: "stale" };
      }
      pending = null;
      if (granted !== true) {
        phase = "disconnected";
        publish();
        return { accepted: true, resumed: false };
      }
      const epoch = ++nextEpoch;
      const window = Object.freeze({ id: current.windowId, epoch });
      activeWindow = Object.freeze({ token: window, revision: ownership.revision });
      phase = "active";
      record({
        kind: "started", revision: ownership.revision, binding: ownership.binding,
        windowId: current.windowId, epoch, resumed: true,
      });
      publish();
      return { accepted: true, resumed: true, window };
    },
    assign(assigneeId: string, approvalGeneration: number): boolean {
      if (phase === "terminated") return false;
      const next = changeAssignee(ownership, assigneeId, approvalGeneration);
      if (next === ownership) return false;
      ownership = next;
      record({ kind: "approved", revision: next.revision, binding: next.binding });
      activeWindow = null;
      pending = null;
      if (phase === "active" || phase === "resuming") phase = "disconnected";
      publish();
      return true;
    },
    expire(): boolean {
      return terminalUpdate(expireOwnership(ownership), "expired");
    },
    revoke(): boolean {
      return terminalUpdate(revokeOwnership(ownership), "revoked");
    },
    hostEnd(): boolean {
      return terminalUpdate(hostEndOwnership(ownership), "hostEnded");
    },
    terminate(token?: TerminalWindow): boolean {
      if (phase === "terminated") return false;
      if (phase === "active") {
        if (!matchesActive(token)) return false;
      } else if (token !== undefined) {
        return false;
      }
      return finish("terminated");
    },
    permitsAssignment,
    permitsFixture: permitsAssignment,
    input(token: TerminalWindow, _data?: string): boolean {
      return activeMatches(token);
    },
    output(token: TerminalWindow, _data?: string): boolean {
      return activeMatches(token);
    },
  };
}

export type TerminalOwnershipController = ReturnType<typeof createTerminalLifecycle>;
