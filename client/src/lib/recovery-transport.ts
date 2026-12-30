import { RecoverySession } from "./recovery-session.ts";
import { RECOVERY_LIMIT_MS, type RecoveryContext, type ViewSettings } from "./recovery-window.ts";

export type RecoveryTransportOwner = {
  owner: object;
  current(): RecoveryContext;
  readView(): ViewSettings;
  clearView(): void;
  restoreView(view: ViewSettings): void;
  openReconnect(): MessagePort | null;
  verifyReconnect(port: MessagePort): RecoveryContext | null;
};

type Endpoint = { port: MessagePort; close(): void };

// The owner supplies dedicated local ports and verifies their bindings through
// its own authority. Call refresh on every authority or visibility change,
// and close before replacing the owner or its connection outside recovery.
// The wire carries fixed control frames only.
export function attachRecoveryTransport(owner: RecoveryTransportOwner, initial: MessagePort) {
  function discardInitial() {
    try { initial.close(); } catch { /* Still clear the renderer. */ }
    clearPixels();
  }
  let recovery: RecoverySession;
  try {
    recovery = new RecoverySession(owner.owner, owner.current());
  } catch (error) {
    discardInitial();
    throw error;
  }
  const used = new WeakSet<MessagePort>();
  let active: Endpoint | null = null;
  let pending: Endpoint | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function listen(port: MessagePort, receive: (frame: unknown) => void, lost: () => void,
                  failed: () => void): Endpoint {
    used.add(port);
    function message(event: MessageEvent<unknown>) {
      if (event.ports.length) {
        for (const transferred of event.ports) transferred.close();
        failed();
      } else {
        receive(event.data);
      }
    }
    port.addEventListener("message", message);
    port.addEventListener("messageerror", failed);
    port.addEventListener("close", lost);
    port.start();
    return { port, close() {
      port.removeEventListener("message", message);
      port.removeEventListener("messageerror", failed);
      port.removeEventListener("close", lost);
      port.close();
    } };
  }

  function refresh() {
    try {
      recovery.update(owner.current());
    } catch {
      recovery.cancel();
    }
  }

  function expire() {
    clearTimeout(timer);
    timer = undefined;
    refresh();
    scheduleDeadline();
  }

  function scheduleDeadline() {
    const state = recovery.getSnapshot();
    if (timer === undefined && (state.phase === "waiting" || state.phase === "restoring")) {
      timer = setTimeout(expire, Math.ceil(RECOVERY_LIMIT_MS - state.elapsedMs));
    }
  }

  function clearPixels() {
    try {
      owner.clearView();
      return true;
    } catch {
      // A transient renderer failure may have left pixels behind.
      try { owner.clearView(); } catch { /* No other renderer access. */ }
      return false;
    }
  }

  function disconnect(port: MessagePort) {
    if (active?.port !== port) return;
    if (recovery.getSnapshot().phase !== "connected") return recovery.cancel();
    const lost = active;
    active = null;
    recovery.disconnect(() => {
      let view: ViewSettings | null = null;
      try {
        lost.close();
        recovery.refresh();
        if (recovery.getSnapshot().phase === "connected") refresh();
        if (recovery.getSnapshot().phase === "connected") view = { ...owner.readView() };
        recovery.refresh();
        if (recovery.getSnapshot().phase === "connected") refresh();
      } catch {
        // A failed close or capture cannot authorize a restore.
        view = null;
      }
      const cleared = clearPixels();
      recovery.refresh();
      if (recovery.getSnapshot().phase === "connected") refresh();
      return cleared ? view : null;
    });
  }

  function watch(port: MessagePort, attempt?: symbol): Endpoint {
    function fail() {
      if (active?.port === port) recovery.cancel();
      else if (attempt && pending?.port === port) recovery.fail(attempt);
    }
    return listen(port, frame => {
      if (active?.port === port) {
        if (frame === "recovery-disconnect") disconnect(port);
        else fail();
        return;
      }
      if (!attempt || pending?.port !== port) return;
      if (frame !== "recovery-ready") return fail();
      refresh();
      if (recovery.pendingAttempt !== attempt) return;
      let verified: RecoveryContext | null;
      try {
        const binding = owner.verifyReconnect(port);
        verified = binding && { ...binding };
      } catch {
        return fail();
      }
      refresh();
      if (!verified) return fail();
      if (recovery.pendingAttempt !== attempt || pending?.port !== port) return;
      active = pending;
      pending = null;
      recovery.complete(attempt, verified, view => {
        try {
          owner.restoreView(view);
        } finally {
          // Reentrant teardown may precede the renderer's last partial draw.
          if (active?.port !== port) clearPixels();
        }
        if (active?.port === port) refresh();
      });
    }, () => {
      if (active?.port === port) disconnect(port);
      else fail();
    }, fail);
  }

  const unsubscribe = recovery.subscribe(() => {
    const { phase } = recovery.getSnapshot();
    // First subscriber runs before UI callbacks. Keep the same timer through
    // consent, verification and drawing, even when observers reenter.
    if (phase === "waiting" || phase === "restoring") return scheduleDeadline();
    clearTimeout(timer);
    timer = undefined;
    if (phase === "connected") return;
    unsubscribe();
    const closing = active ?? pending;
    const visible = active !== null;
    active = pending = null;
    try { closing?.close(); } catch { /* Still clear the renderer. */ }
    if (visible) clearPixels();
  });

  if (recovery.getSnapshot().phase === "connected") {
    try {
      active = watch(initial);
    } catch (error) {
      unsubscribe();
      discardInitial();
      throw error;
    }
  } else {
    unsubscribe();
    discardInitial();
  }

  function reconnect(): boolean {
    refresh();
    const attempt = recovery.pendingAttempt;
    if (!attempt || pending) return false;
    let port: MessagePort | null;
    try {
      port = owner.openReconnect();
    } catch {
      recovery.fail(attempt);
      return false;
    }
    if (!port || used.has(port)) {
      recovery.fail(attempt);
      return false;
    }
    refresh();
    if (recovery.pendingAttempt !== attempt || pending) {
      port.close();
      return false;
    }
    try {
      pending = watch(port, attempt);
      port.postMessage("recovery-request");
      return true;
    } catch {
      if (!pending) {
        try { port.close(); } catch { /* No usable endpoint. */ }
      }
      recovery.fail(attempt);
      return false;
    }
  }

  return { recovery, refresh, reconnect, close() {
    recovery.cancel();
    unsubscribe();
  } };
}
