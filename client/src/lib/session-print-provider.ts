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

  function snapshot(): { context: PrintContext | null; changed: boolean } {
    let raw: PrintContext | null = null;
    try {
      raw = authority();
    } catch {
      raw = null;
    }
    const scope = allowedPrintScope(raw);
    const context = scope ? raw : null;
    const changed = observedScope === null
      ? scope !== null
      : scope === null || !samePrintScope(observedScope, scope);
    observedScope = scope;
    observedContext = context;
    return { context, changed };
  }

  let handoff: ReturnType<typeof createPrintHandoff>;
  function guardedRead(): PrintContext | null {
    const next = snapshot();
    if (next.changed) handoff.invalidate();
    return next.context;
  }

  handoff = createPrintHandoff(guardedRead, transport, output);

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One failed listener must not block the rest.
      }
    }
  }

  function update(): PrintContext | null {
    if (disposed) return null;
    const next = snapshot();
    if (next.changed) {
      handoff.invalidate();
      notify();
    }
    return next.context;
  }

  function load(token: PrintJobToken) {
    if (disposed) return null;
    const next = snapshot();
    if (next.changed) handoff.invalidate();
    if (!next.context) return null;
    return handoff.load(token);
  }

  const sink: PrintSink = (pdf, token) => {
    if (disposed) throw new Error("Print exchange permission lost");
    const next = snapshot();
    if (next.changed) handoff.invalidate();
    if (!next.context) throw new Error("Print exchange permission lost");
    return handoff.sink(pdf, token);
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

  snapshot();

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
      handoff.invalidate();
      notify();
      listeners.clear();
    },
  });
}
