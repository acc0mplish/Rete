import type { PrintBridge } from "./print-exchange.ts";
import { allowedPrintScope } from "./session-print-policy.ts";
import { createSessionPrintProvider } from "./session-print-provider.ts";
import type { PrintContext, PrintSink } from "./session-print.ts";
import type { SessionPrintBinding } from "./session-print-session.ts";
import type {
  SessionServicesSession,
  SessionServicesSnapshot,
} from "./session-services.ts";
import {
  getSessionPrintHost,
  type SessionPrintHostConfig,
  type SessionToolServicesProvider,
} from "./session-tool-host.ts";

export type SessionPrintToolSession = {
  readonly id?: unknown;
  readonly kind?: unknown;
  readonly state?: unknown;
  readonly mode?: unknown;
  readonly viewOnly?: unknown;
  readonly viewOnlyPending?: unknown;
  readonly viewOnlyLocked?: unknown;
  readonly closedReason?: unknown;
  readonly qualityConnection?: unknown;
  readonly transportEpoch?: unknown;
  readonly subscribe?: (listener: () => void) => () => void;
};

export type SessionPrintToolOptions = Readonly<{
  session: SessionPrintToolSession;
  /** Trusted per-session configuration; defaults to the installed session tool host. */
  host?: SessionPrintHostConfig;
}>;

function liveSession(session: SessionPrintToolSession): boolean {
  try {
    if (!session || typeof session !== "object") return false;
    if (session.kind !== undefined && session.kind !== null && session.kind !== "desktop") return false;
    if (session.state !== "live" || session.closedReason != null) return false;
    if (session.mode !== "desktop") return false;
    if (session.viewOnly || session.viewOnlyPending || session.viewOnlyLocked) return false;
    if (session.qualityConnection == null || session.transportEpoch == null) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Adapt a host print authority, document transport and local output sink into
 * the session print service slot. The slot stays absent without an approved
 * print context for this exact session and without a real bridge and sink.
 */
export function createSessionPrintToolProvider(options: SessionPrintToolOptions): SessionToolServicesProvider {
  const { session } = options;
  if (!session || typeof session !== "object") throw new TypeError("Missing print session");
  const configured = options.host !== undefined ? options.host : getSessionPrintHost(session);
  const host = configured && typeof configured === "object" ? configured : undefined;

  const listeners = new Set<() => void>();
  const stops: (() => void)[] = [];
  let disposed = false;
  let printProvider: ReturnType<typeof createSessionPrintProvider> | undefined;

  if (host && typeof host.authority === "function" &&
      typeof host.transport === "function" && typeof host.output === "function") {
    const transport: PrintBridge = host.transport;
    const output: PrintSink = host.output;
    const authorityHost = host.authority.bind(host);
    const authority = (): PrintContext | null => {
      if (disposed || !liveSession(session)) return null;
      if (typeof session.id !== "string" || !session.id) return null;
      try {
        const context = authorityHost() ?? null;
        const scope = allowedPrintScope(context);
        if (!scope || scope.sessionId !== session.id) return null;
        return context;
      } catch {
        return null;
      }
    };
    try {
      printProvider = createSessionPrintProvider(authority, transport, output);
    } catch {
      printProvider = undefined;
    }
  }

  let printRevision = 0;
  let cachedKey: {
    session: SessionServicesSession;
    qualityConnection: unknown;
    transportEpoch: unknown;
    print: SessionPrintBinding | undefined;
    revision: number;
  } | undefined;
  let cachedSnapshot: SessionServicesSnapshot | null | undefined;

  function compute(): SessionServicesSnapshot | null {
    if (disposed) return null;
    if (!liveSession(session)) {
      cachedKey = undefined;
      cachedSnapshot = null;
      return null;
    }
    let binding: SessionPrintBinding | undefined;
    if (printProvider) {
      try {
        const context = printProvider.update();
        if (context) binding = printProvider.binding;
      } catch {
        binding = undefined;
      }
    }
    const baseSession = session as unknown as SessionServicesSession;
    const qualityConnection = session.qualityConnection;
    const transportEpoch = session.transportEpoch;
    if (
      cachedKey && cachedKey.session === baseSession &&
      cachedKey.qualityConnection === qualityConnection &&
      cachedKey.transportEpoch === transportEpoch && cachedKey.print === binding &&
      cachedKey.revision === printRevision
    ) {
      return cachedSnapshot ?? null;
    }
    cachedKey = { session: baseSession, qualityConnection, transportEpoch, print: binding, revision: printRevision };
    cachedSnapshot = Object.freeze({
      session: baseSession,
      qualityConnection,
      transportEpoch,
      ...(binding ? { print: binding } : {}),
    });
    return cachedSnapshot;
  }

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // One broken observer must not block the rest.
      }
    }
  }

  let published: SessionServicesSnapshot | null = compute();

  function reconcile() {
    if (disposed) return;
    const next = compute();
    if (next === published) return;
    published = next;
    notify();
  }

  if (printProvider) {
    try {
      const off = printProvider.subscribe(() => {
        printRevision++;
        reconcile();
      });
      if (typeof off === "function") stops.push(off);
    } catch {
      // Without change notifications the provider still revalidates on reads.
    }
  }
  if (typeof session.subscribe === "function") {
    try {
      const off = session.subscribe(() => {
        if (disposed) return;
        if (printProvider) {
          try {
            printProvider.update();
          } catch {
            // The next read fails closed.
          }
        }
        reconcile();
      });
      if (typeof off === "function") stops.push(off);
    } catch {
      // Session changes are still revalidated on reads.
    }
  }

  return {
    getSnapshot: compute,
    subscribe(listener: () => void): () => void {
      if (disposed || typeof listener !== "function") return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const stop of stops.splice(0).reverse()) {
        try {
          stop();
        } catch {
          // Continue releasing independent subscriptions.
        }
      }
      try {
        printProvider?.dispose();
      } catch {
        // Teardown is best-effort.
      }
      cachedKey = undefined;
      cachedSnapshot = null;
      const hadPublished = published !== null;
      published = null;
      if (hadPublished) notify();
      listeners.clear();
    },
  };
}
