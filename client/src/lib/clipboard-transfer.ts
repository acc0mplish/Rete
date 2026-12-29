import {
  clipboardDecision, clipboardDirections, clipboardTypes, sameClipboardScope,
  type ClipboardAccessState, type ClipboardDirection, type ClipboardMethod,
  type ClipboardRoute, type ClipboardType,
} from "./clipboard-access.ts";

export type ClipboardItem =
  | Readonly<{ type: "text"; body: string }>
  | Readonly<{ type: "image" | "file"; body: Blob }>;

type Outcome = "sent" | "cancelled" | "rejected" | "failed";

type ClipboardAudit = Readonly<{
  type: ClipboardType;
  direction: ClipboardDirection;
  outcome: Outcome;
}>;

type ClipboardAdapter = Readonly<{
  // Preparation cannot access clipboard contents. The returned function must
  // dispatch synchronously and must not schedule a subsequent clipboard write.
  prepare: (
    route: ClipboardRoute,
    method: ClipboardMethod,
    signal: AbortSignal,
  ) => Promise<(item: ClipboardItem) => undefined>;
  audit: (event: ClipboardAudit) => void;
}>;

declare const ticketBrand: unique symbol;
type Ticket = { readonly [ticketBrand]: true };
type Pending = {
  route: ClipboardRoute;
  item?: ClipboardItem;
  abort: AbortController;
  preparing: boolean;
};

function snapshot(state: ClipboardAccessState | undefined) {
  if (!state) return undefined;
  const copyCells = (cells: ClipboardAccessState["policy"]) => Object.freeze(
    Object.fromEntries(clipboardTypes.map((type) => [type, Object.freeze(
      Object.fromEntries(clipboardDirections.map((direction) => [direction, cells[type]?.[direction]])),
    )])),
  );
  return Object.freeze({
    scope: Object.freeze({ sessionId: state.scope.sessionId, targetId: state.scope.targetId,
      generation: state.scope.generation, approvalGeneration: state.scope.approvalGeneration }),
    platform: state.platform,
    active: state.active,
    consent: state.consent,
    capabilities: copyCells(state.capabilities),
    policy: copyCells(state.policy),
  });
}

export function createClipboardTransfer(adapter: ClipboardAdapter) {
  let state: ClipboardAccessState | undefined;
  let signature: string | undefined;
  const pending = new Map<Ticket, Pending>();
  const listeners = new Set<() => void>();

  function audit(route: ClipboardRoute, outcome: Outcome) {
    adapter.audit({ type: route.type, direction: route.direction, outcome });
  }

  function update(next?: ClipboardAccessState) {
    const current = snapshot(next);
    const nextSignature = JSON.stringify(current);
    if (nextSignature === signature) return;
    signature = nextSignature;
    state = current;
    const cancelled = [...pending.values()];
    pending.clear();
    for (const entry of cancelled) entry.item = undefined;
    for (const entry of cancelled) entry.abort.abort();
    for (const listener of listeners) listener();
    for (const entry of cancelled) audit(entry.route, "cancelled");
  }

  function queue(route: ClipboardRoute, item: ClipboardItem): Ticket | undefined {
    const decision = clipboardDecision(state, route.type, route.direction);
    if (!state || !sameClipboardScope(state.scope, route.scope) || decision.status !== "allowed" ||
        item.type !== route.type ||
        (item.type === "text" ? typeof item.body !== "string" : !(item.body instanceof Blob))) return;
    const ticket = Object.freeze({}) as Ticket;
    pending.set(ticket, {
      route: Object.freeze({ scope: state.scope, type: route.type, direction: route.direction }),
      item: item.type === "text"
        ? Object.freeze({ type: item.type, body: item.body })
        : Object.freeze({ type: item.type, body: item.body }),
      abort: new AbortController(),
      preparing: false,
    });
    return ticket;
  }

  function cancel(ticket: Ticket): boolean {
    const entry = pending.get(ticket);
    if (!entry) return false;
    pending.delete(ticket);
    entry.item = undefined;
    entry.abort.abort();
    audit(entry.route, "cancelled");
    return true;
  }

  async function confirm(ticket: Ticket, route: ClipboardRoute): Promise<Outcome> {
    const entry = pending.get(ticket);
    if (!entry || entry.preparing) return "rejected";
    const decision = clipboardDecision(state, route.type, route.direction);
    if (!state || !sameClipboardScope(state.scope, route.scope) ||
        !sameClipboardScope(entry.route.scope, route.scope) ||
        entry.route.type !== route.type || entry.route.direction !== route.direction ||
        decision.status !== "allowed") {
      pending.delete(ticket);
      entry.item = undefined;
      entry.abort.abort();
      audit(entry.route, "rejected");
      return "rejected";
    }

    const approved = state;
    entry.preparing = true;
    let outcome: Outcome;
    try {
      const send = await adapter.prepare(entry.route, decision.method, entry.abort.signal);
      if (state !== approved || entry.abort.signal.aborted || !pending.delete(ticket)) return "cancelled";
      const item = entry.item;
      entry.item = undefined;
      if (!item) return "cancelled";
      send(item);
      outcome = "sent";
    } catch {
      if (entry.abort.signal.aborted) return "cancelled";
      pending.delete(ticket);
      entry.item = undefined;
      outcome = "failed";
    }
    audit(entry.route, outcome);
    return outcome;
  }

  return {
    update,
    queue,
    cancel,
    confirm,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type ClipboardTransfer = ReturnType<typeof createClipboardTransfer>;
