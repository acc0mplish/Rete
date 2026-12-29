import {
  RecoveryWindow, type RecoveryContext, type RecoveryState, type ViewSettings,
} from "./recovery-window.ts";

export type RecoverySessionState = RecoveryState | { phase: "revoked" };

// A single recovery window, owned by one viewer. Feed all authority and
// visibility changes synchronously, including while the overlay is unmounted.
export class RecoverySession {
  readonly owner: object;
  private readonly window: RecoveryWindow;
  private readonly listeners = new Set<() => void>();
  private readonly hadApproval: boolean;
  private connection: symbol | null;
  private attempt: symbol | null = null;
  private current: RecoveryContext;
  private state: RecoverySessionState = { phase: "blocked", reason: "approval" };

  constructor(owner: object, initial: RecoveryContext, clock?: () => number) {
    this.owner = owner;
    this.window = new RecoveryWindow(clock);
    this.current = { ...initial };
    this.connection = this.window.arm(this.current);
    this.hadApproval = this.connection !== null;
    this.refresh();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = () => this.state;

  update(current: RecoveryContext) {
    this.current = { ...current };
    this.refresh();
  }

  disconnect(view: ViewSettings) {
    if (!this.connection) return;
    const ticket = this.connection;
    this.connection = null;
    this.window.disconnect(ticket, this.current, view);
    this.refresh();
  }

  refresh = () => {
    const observed = this.window.observe(this.current);
    const next: RecoverySessionState =
      observed.phase === "blocked" && observed.reason === "approval" && this.hadApproval
        ? { phase: "revoked" } : observed;
    if (next.phase !== "restoring") this.attempt = null;
    const previous = this.state;
    if (next.phase === previous.phase) {
      if (next.phase === "blocked" && previous.phase === "blocked") {
        if (next.reason === previous.reason) return;
      } else if ("elapsedMs" in next && "elapsedMs" in previous) {
        if (next.elapsedMs === previous.elapsedMs) return;
      } else {
        return;
      }
    }
    this.state = next;
    for (const listener of this.listeners) listener();
  };

  // Consent is local. The owner may capture this token for an independently
  // initiated transport attempt; recording it starts no transport.
  requestRestore = () => {
    const attempt = this.window.begin(this.current);
    if (attempt) this.attempt = attempt;
    this.refresh();
  };

  get pendingAttempt() { return this.attempt; }

  // Report only verified transport results, with the token captured at transport start.
  complete(attempt: symbol, reported: RecoveryContext): ViewSettings | null {
    const result = this.window.complete(attempt, reported, this.current);
    if (result) this.connection = result.ticket;
    this.refresh();
    return result?.view ?? null;
  }

  fail(attempt: symbol) {
    this.window.fail(attempt, this.current);
    this.refresh();
  }

  cancel() {
    this.window.cancel();
    this.refresh();
  }
}
