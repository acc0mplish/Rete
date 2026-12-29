export const RECOVERY_LIMIT_MS = 15_000;

export type RecoveryContext = Readonly<{
  target: string;
  session: string;
  approvalGeneration: number;
  approved: boolean;
  enabled: boolean;
  visible: boolean;
}>;

export type ViewSettings = Readonly<{
  monitor: string;
  scale: number;
  scrollX: number;
  scrollY: number;
}>;

export type RecoveryReason =
  | "disabled" | "approval" | "expired" | "hidden" | "target" | "session" | "unavailable";

export type RecoveryState =
  | { phase: "connected" }
  | { phase: "waiting" | "restoring"; elapsedMs: number }
  | { phase: "blocked"; reason: RecoveryReason };

type Ticket = symbol;
type Identity = Pick<RecoveryContext, "target" | "session" | "approvalGeneration">;
type Connection = { identity: Identity; ticket: Ticket };
type Interruption = {
  startedAt: number;
  observedAt: number;
  view: ViewSettings;
  attempt: Ticket | null;
};

function contextReason(context: RecoveryContext, identity?: Identity): RecoveryReason | null {
  if (!context.enabled) return "disabled";
  if (!context.visible) return "hidden";
  if (!context.target || (identity && identity.target !== context.target)) return "target";
  if (!context.session || (identity && identity.session !== context.session)) return "session";
  if (!context.approved || !Number.isSafeInteger(context.approvalGeneration) ||
      context.approvalGeneration < 0 ||
      (identity && identity.approvalGeneration !== context.approvalGeneration)) return "approval";
  return null;
}

function snapshot(view: ViewSettings): ViewSettings | null {
  const { monitor, scale, scrollX, scrollY } = view;
  if (typeof monitor !== "string" || !monitor || !Number.isFinite(scale) || scale <= 0 ||
      !Number.isFinite(scrollX) || !Number.isFinite(scrollY)) return null;
  return { monitor, scale, scrollX, scrollY };
}

export class RecoveryWindow {
  private connection: Connection | null = null;
  private interruption: Interruption | null = null;
  private reason: RecoveryReason = "approval";

  private readonly clock: () => number;

  constructor(clock: () => number = () => performance.now()) {
    this.clock = clock;
  }

  // Call only for a newly established session following verified human approval.
  arm(context: RecoveryContext): Ticket | null {
    const reason = contextReason(context);
    if (reason) return this.block(reason);
    const { target, session, approvalGeneration } = context;
    this.interruption = null;
    const ticket = Symbol();
    this.connection = { identity: { target, session, approvalGeneration }, ticket };
    return ticket;
  }

  // The owner must discard pending input on transport loss and feed every
  // visibility and authority change to observe, even between recovery callbacks.
  disconnect(ticket: Ticket, context: RecoveryContext, view: ViewSettings): void {
    if (this.connection?.ticket !== ticket) return;
    if (this.observe(context).phase !== "connected") return;
    const saved = snapshot(view);
    const now = this.clock();
    if (!saved || !Number.isFinite(now)) {
      this.block("unavailable");
      return;
    }
    this.interruption = { startedAt: now, observedAt: now, view: saved, attempt: null };
  }

  observe(context: RecoveryContext): RecoveryState {
    const reason = contextReason(context, this.connection?.identity);
    if (this.connection && reason) this.block(reason);
    if (!this.connection) return { phase: "blocked", reason: this.reason };
    const pending = this.interruption;
    if (!pending) return { phase: "connected" };

    const now = this.clock();
    const elapsedMs = now - pending.startedAt;
    if (!Number.isFinite(now) || now < pending.observedAt || elapsedMs >= RECOVERY_LIMIT_MS) {
      this.block("expired");
      return { phase: "blocked", reason: "expired" };
    }
    pending.observedAt = now;
    return { phase: pending.attempt ? "restoring" : "waiting", elapsedMs };
  }

  // Call from the explicit recovery action, before requesting reconnect.
  begin(context: RecoveryContext): Ticket | null {
    const state = this.observe(context);
    if (state.phase !== "waiting" || !this.interruption) return null;
    return (this.interruption.attempt = Symbol());
  }

  // reported describes the reconnect result; current is live authoritative state.
  complete(attempt: Ticket, reported: RecoveryContext, current: RecoveryContext):
    { ticket: Ticket; view: ViewSettings } | null {
    if (this.interruption?.attempt !== attempt || this.observe(current).phase !== "restoring") {
      return null;
    }
    const pending = this.interruption;
    const connection = this.connection;
    if (!pending || !connection) return null;
    const reason = contextReason(reported, connection.identity);
    if (reason) return this.block(reason);
    const ticket = Symbol();
    this.connection = { identity: connection.identity, ticket };
    this.interruption = null;
    return { ticket, view: pending.view };
  }

  fail(attempt: Ticket, current: RecoveryContext): void {
    if (this.interruption?.attempt === attempt && this.observe(current).phase === "restoring") {
      this.block("unavailable");
    }
  }

  cancel(): void {
    if (this.connection) this.block("unavailable");
  }

  private block(reason: RecoveryReason): null {
    this.reason = reason;
    this.connection = null;
    this.interruption = null;
    return null;
  }
}
