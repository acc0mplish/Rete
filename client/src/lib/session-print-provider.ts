import { createPrintHandoff } from "./print-handoff.ts";
import type { PrintAuthority, PrintBridge } from "./print-exchange.ts";
import { allowedPrintScope, samePrintScope } from "./session-print-policy.ts";
import type { PrintContext, PrintJobToken, PrintScope, PrintSink } from "./session-print.ts";
import type { SessionPrintBinding } from "./session-print-session.ts";

/** Trusted document transport paired with the provider's handoff for one adapter lifetime. */
export type SessionPrintTransport = PrintBridge;

export type SessionPrintProvider = Readonly<{
  /** Session binding consumed by the existing SessionPrint panel and queue. */
  binding: SessionPrintBinding;
  /** Observe an authority transition; returns the current valid context or null. */
  update(): PrintContext | null;
  subscribe(listener: () => void): () => void;
  /** Invalidate pending work, abort the transport and destroy retained bytes. */
  dispose(): void;
}>;

/**
 * Composes the handoff with a trusted authority source, document transport and
 * local approved output sink. The host calls update() on session, gate or teardown
 * transitions (including transient withdrawals) and dispose() when abandoning review.
 * Authority is also rechecked before every load, release and transport reply.
 * Every observed authority change synchronously invalidates the handoff and notifies
 * subscribers once; an operation whose preflight was invalidated is not issued.
 */
export function createSessionPrintProvider(
  authority: PrintAuthority,
  transport: SessionPrintTransport,
  output: PrintSink,
): SessionPrintProvider {
  let disposed = false;
  let observedScope: PrintScope | null = null;
  let observedContext: PrintContext | null = null;
  const listeners = new Set<() => void>();
  let handoff: ReturnType<typeof createPrintHandoff> | undefined;
  let invalidating = false;
  let notifying = false;
  let pendingInvalidations = 0;
  let pendingNotifications = 0;
  let transitionEpoch = 0;

  function readAuthority(): { scope: PrintScope | null; context: PrintContext | null } {
    let raw: PrintContext | null = null;
    try {
      raw = authority();
    } catch {
      raw = null;
    }
    const scope = allowedPrintScope(raw);
    return { scope, context: scope ? raw : null };
  }

  function flushNotifications() {
    if (notifying || invalidating || !handoff) return;
    if (pendingInvalidations > 0) return;
    notifying = true;
    try {
      while (pendingNotifications > 0 && pendingInvalidations === 0 && !invalidating) {
        pendingNotifications--;
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // One failed listener must not block the rest.
          }
        }
      }
    } finally {
      notifying = false;
      if (disposed) listeners.clear();
    }
  }

  function flushInvalidations() {
    if (invalidating) return;
    while (pendingInvalidations > 0) {
      if (!handoff) return;
      pendingInvalidations--;
      invalidating = true;
      try {
        handoff.invalidate();
      } finally {
        invalidating = false;
      }
    }
    flushNotifications();
  }

  function requestInvalidate() {
    pendingInvalidations++;
    flushInvalidations();
  }

  function observeSnapshot(): { context: PrintContext | null; changed: boolean } {
    const next = readAuthority();
    const changed = observedScope === null
      ? next.scope !== null
      : next.scope === null || !samePrintScope(observedScope, next.scope);
    observedScope = next.scope;
    observedContext = next.context;
    if (changed) {
      transitionEpoch++;
      pendingNotifications++;
      requestInvalidate();
    }
    return { context: next.context, changed };
  }

  const initial = readAuthority();
  observedScope = initial.scope;
  observedContext = initial.context;

  function guardedRead(): PrintContext | null {
    if (disposed) return null;
    const next = observeSnapshot();
    if (disposed) return null;
    // A change invalidates the operation that invoked this guard, so fail it closed.
    return next.changed ? null : observedContext;
  }

  handoff = createPrintHandoff(guardedRead, transport, output);
  if (pendingInvalidations > 0) flushInvalidations();

  function update(): PrintContext | null {
    if (disposed) return null;
    observeSnapshot();
    return disposed ? null : observedContext;
  }

  function load(token: PrintJobToken) {
    if (disposed) return null;
    const epoch = transitionEpoch;
    observeSnapshot();
    const active = handoff;
    if (disposed || transitionEpoch !== epoch || !observedContext || !active) return null;
    return active.load(token);
  }

  const sink: PrintSink = (pdf, token) => {
    if (disposed) throw new Error("Print exchange permission lost");
    const epoch = transitionEpoch;
    observeSnapshot();
    const active = handoff;
    if (disposed || transitionEpoch !== epoch || !observedContext || !active) {
      throw new Error("Print exchange permission lost");
    }
    return active.sink(pdf, token);
  };

  const binding: SessionPrintBinding = Object.freeze({
    get context() {
      return disposed ? null : observedContext;
    },
    load,
    get sink() {
      return disposed ? undefined : sink;
    },
  });

  return Object.freeze({
    binding,
    update,
    subscribe(listener: () => void) {
      if (typeof listener !== "function" || disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      observedScope = null;
      observedContext = null;
      transitionEpoch++;
      pendingNotifications++;
      requestInvalidate();
      flushNotifications();
    },
  });
}
