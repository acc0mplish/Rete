// Entry point for attaching a Web session file-drop binding to a session slot.
//
// Host inputs are used as-is: authorization and clipboard.files negotiation are
// never inferred. The binding's existing gates decide whether a grant is
// published; this module only constructs the binding and registers it while
// the exact session is live.
import type { RemoteSession } from "./session.ts";
import type { SessionFileDropBinding } from "./session-file-drop.ts";
import {
  createSessionFileDropBinding,
  type SessionFileDropBindingOptions,
} from "./session-file-drop-provider.ts";
import type { SessionServicesProvider } from "./session-services.ts";

export type SessionFileDropRegistrationOptions = Readonly<{
  fileDrop: SessionFileDropBinding;
  services?: SessionServicesProvider;
}>;

type RegisterSessionFileDrop = (
  session: RemoteSession,
  options: SessionFileDropRegistrationOptions,
) => () => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function isSubscribableSource(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.getSnapshot === "function" && typeof value.subscribe === "function";
}

function assertInputs(options: unknown, register: unknown, services: unknown): void {
  if (!isRecord(options)) throw new TypeError("attachSessionFileDrop requires options");
  const { session, channel, uploadAuthorization, clipboardFilesNegotiation } = options;
  if (!isRecord(session) || typeof session.subscribe !== "function") {
    throw new TypeError("attachSessionFileDrop requires a subscribable session");
  }
  if (!isRecord(channel)) throw new TypeError("attachSessionFileDrop requires a channel");
  if (!isSubscribableSource(uploadAuthorization)) {
    throw new TypeError("attachSessionFileDrop requires uploadAuthorization");
  }
  if (!isSubscribableSource(clipboardFilesNegotiation)) {
    throw new TypeError("attachSessionFileDrop requires clipboardFilesNegotiation");
  }
  if (typeof register !== "function") {
    throw new TypeError("attachSessionFileDrop requires a register callback");
  }
  if (services !== undefined && !isSubscribableSource(services)) {
    throw new TypeError("attachSessionFileDrop requires a valid services provider");
  }
}

function isLiveSession(session: RemoteSession): boolean {
  try {
    return session.state === "live" && session.closedReason == null;
  } catch {
    return false;
  }
}

export function attachSessionFileDrop(
  options: SessionFileDropBindingOptions,
  register: RegisterSessionFileDrop,
  services?: SessionServicesProvider,
): () => void {
  assertInputs(options, register, services);

  const { session } = options;
  const fileDrop = createSessionFileDropBinding(options);
  const registrationOptions: SessionFileDropRegistrationOptions = Object.freeze(
    services === undefined ? { fileDrop } : { fileDrop, services },
  );

  let stopped = false;
  let release: (() => void) | undefined;
  let detachSession: (() => void) | undefined;

  function unregister(): void {
    const current = release;
    release = undefined;
    if (!current) return;
    try {
      current();
    } catch {
      // Keep tearing down the entry even if the host cleanup fails.
    }
  }

  function reconcile(throwOnError: boolean): void {
    if (stopped) return;
    if (!isLiveSession(session)) {
      unregister();
      return;
    }
    if (release) return;
    try {
      const cleanup = register(session, registrationOptions);
      if (typeof cleanup !== "function") {
        throw new TypeError("register must return a cleanup function");
      }
      if (stopped || !isLiveSession(session)) {
        try {
          cleanup();
        } catch {
          // The session is no longer live; the entry is done either way.
        }
        return;
      }
      release = cleanup;
    } catch (error) {
      if (throwOnError) throw error;
    }
  }

  reconcile(true);

  try {
    const off = session.subscribe(() => reconcile(false));
    if (typeof off !== "function") {
      throw new TypeError("session.subscribe must return a cleanup function");
    }
    detachSession = off;
  } catch (error) {
    unregister();
    throw error;
  }

  return () => {
    if (stopped) return;
    stopped = true;
    const off = detachSession;
    detachSession = undefined;
    if (off) {
      try {
        off();
      } catch {
        // Continue releasing the registration.
      }
    }
    unregister();
  };
}
