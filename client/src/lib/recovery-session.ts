import {
  RECOVERY_LIMIT_MS, RecoveryWindow, type RecoveryContext, type RecoveryState, type ViewSettings,
} from "./recovery-window.ts";

export type RecoverySessionState = RecoveryState | { phase: "revoked" };

// A single recovery window, owned by one viewer. Feed all authority and
// visibility changes synchronously, including while the overlay is unmounted.
export class RecoverySession {
  readonly owner: object;
  private readonly window: RecoveryWindow;
  private readonly clock: () => number;
  private capture: { start: number; last: number } | null = null;
  private captureExpired = false;
  private windowStart: number | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly hadApproval: boolean;
  private connection: symbol | null;
  private attempt: symbol | null = null;
  private savedView: ViewSettings | null = null;
  private rendering = false;
  private notifying = false;
  private current: RecoveryContext;
  private state: RecoverySessionState = { phase: "blocked", reason: "approval" };

  constructor(owner: object, initial: RecoveryContext, clock?: () => number) {
    this.owner = owner;
    this.clock = clock ?? (() => performance.now());
    this.window = new RecoveryWindow(() => this.windowStart ?? this.clock());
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

  disconnect(source: ViewSettings | (() => ViewSettings | null)) {
    if (!this.connection) return;
    const ticket = this.connection;
    this.connection = null;
    const start = this.clock();
    this.capture = { start, last: start };
    try {
      const view = typeof source === "function" ? source() : source;
      if (!view) return this.cancel();
      const { monitor, scale, scrollX, scrollY } = view;
      this.refresh();
      if (this.state.phase !== "connected") return;
      this.savedView = { monitor, scale, scrollX, scrollY };
      // Seed only the window's initial sample with the pre-callback loss time.
      this.windowStart = start;
      this.window.disconnect(ticket, this.current, this.savedView);
    } catch {
      this.cancel();
      return;
    } finally {
      this.windowStart = null;
      this.capture = null;
    }
    this.refresh();
  }

  refresh = () => {
    if (this.capture && this.state.phase === "connected" && !this.captureExpired) {
      const now = this.clock();
      const { start, last } = this.capture;
      if (!Number.isFinite(start) || !Number.isFinite(now) || now < last || now - start >= RECOVERY_LIMIT_MS) {
        this.captureExpired = true;
        this.window.cancel();
      }
      this.capture.last = now;
    }
    const observed: RecoveryState = this.captureExpired
      ? { phase: "blocked", reason: "expired" } : this.window.observe(this.current);
    const next: RecoverySessionState =
      observed.phase === "blocked" && observed.reason === "approval" && this.hadApproval
        ? { phase: "revoked" } : observed;
    if (next.phase !== "restoring") this.attempt = null;
    if (next.phase !== "restoring" && next.phase !== "waiting") this.savedView = null;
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
    // A recursive refresh may sample a newer clock on every call. Only
    // substantive transitions (including teardown) need nested delivery.
    if (this.notifying && next.phase === previous.phase && "elapsedMs" in next) return;
    this.state = next;
    const nested = this.notifying;
    this.notifying = true;
    try {
      for (const listener of [...this.listeners]) {
        if (this.state !== next) break;
        if (!this.listeners.has(listener)) continue;
        try { listener(); } catch { /* A broken observer cannot veto the transition. */ }
        if (this.state === next && "elapsedMs" in next) this.refresh();
      }
    } finally {
      this.notifying = nested;
    }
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
  complete(attempt: symbol, reported: RecoveryContext, render?: (view: ViewSettings) => void): ViewSettings | null {
    if (this.rendering || this.notifying) return null;
    if (render && attempt === this.attempt && this.savedView &&
        this.window.observe(this.current).phase === "restoring" &&
        this.window.observe(reported).phase === "restoring") {
      // Keep the interruption live through rendering, including reentrant refreshes.
      this.rendering = true;
      try {
        render({ ...this.savedView });
      } catch {
        this.cancel();
        return null;
      } finally {
        this.rendering = false;
      }
    }
    const result = this.window.complete(attempt, reported, this.current);
    if (result) this.connection = result.ticket;
    this.refresh();
    return result && this.connection === result.ticket && this.state.phase === "connected" ? result.view : null;
  }

  fail(attempt: symbol) {
    this.window.fail(attempt, this.current);
    this.refresh();
  }

  cancel() {
    this.connection = null;
    this.window.cancel();
    this.refresh();
  }
}
