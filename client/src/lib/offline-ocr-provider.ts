import {
  captureDenial, createSyntheticCaptureCapability, invalidateCaptureCapability,
  onCaptureInvalidated, syntheticCaptureGrant, type CaptureCapability, type CaptureScope,
} from "./capture-access.ts";
import { ocrProfileDenial, type OcrProfileSource } from "./ocr-profile.ts";
import { platformOcrAdapter, type LocalRecognizer, type OcrOptions } from "./screen-ocr.ts";
import type { SessionOcrBinding } from "../components/ScreenOcrSession.ts";

/** Native detector injected by a trusted host only when it can attest offline operation. */
export type PlatformOfflineTextDetector = Readonly<{
  detect(image: ImageData, signal?: AbortSignal): Promise<readonly { rawValue: string }[]>;
}>;

/** Approved capture scope and profile supplied by the trusted session owner. */
export type OfflineOcrApproval = Readonly<{
  scope: CaptureScope; capability: CaptureCapability; profile: OcrProfileSource;
  clipboard?: OcrOptions["clipboard"]; audit?: OcrOptions["audit"];
}>;

/** Immutable approval snapshots with synchronous change notification. */
export type OfflineOcrApprovalSource = Readonly<{
  getSnapshot(): OfflineOcrApproval | undefined;
  subscribe(changed: () => void): () => void;
}>;

export type OfflineOcrProvider = Readonly<{
  getBinding(): SessionOcrBinding | undefined;
  subscribe(changed: () => void): () => void;
  dispose(): void;
}>;

type Grants = NonNullable<ReturnType<typeof syntheticCaptureGrant>>;
type GrantCandidate = Readonly<{ approval: OfflineOcrApproval; grant: Grants }>;
type Active = Readonly<{
  approval: OfflineOcrApproval; binding: SessionOcrBinding;
  alive: () => boolean; dispose: () => void;
}>;

function ocrBuildEnabled() { return !import.meta.env || import.meta.env.VITE_RETE_SCREEN_OCR === "1"; }
function profileAllowed(profile: OcrProfileSource) { return ocrProfileDenial(ocrBuildEnabled(), profile) === undefined; }
function validScope(scope: CaptureScope | undefined): scope is CaptureScope {
  return !!scope && typeof scope.sessionId === "string" && scope.sessionId !== "" &&
    typeof scope.surfaceId === "string" && scope.surfaceId !== "" &&
    typeof scope.grantId === "string" && scope.grantId !== "";
}
function sameScope(left: CaptureScope, right: CaptureScope) {
  return left.sessionId === right.sessionId && left.surfaceId === right.surfaceId &&
    left.grantId === right.grantId;
}
function abortError() { return new DOMException("Offline OCR aborted", "AbortError"); }

function createActive(
  approval: OfflineOcrApproval, grant: Grants, adapter: LocalRecognizer, onRevoked: () => void,
): Active | undefined {
  let alive = true;
  let releaseInvalidated = () => {};
  let releaseDerived = () => {};
  const running = new Set<AbortController>();
  const subscriptions = new Set<() => void>();
  const { capability, profile } = approval;
  const frozenScope = Object.freeze({ ...approval.scope });

  const derived = createSyntheticCaptureCapability({
    scope: frozenScope,
    canvas: grant.canvas,
    current: () => alive && syntheticCaptureGrant(capability) === grant &&
      profileAllowed(profile) ? grant.current() : undefined,
    subscribe(listener) {
      if (!alive || syntheticCaptureGrant(capability) !== grant) { listener(); return () => {}; }
      let released = false;
      const cleanups: (() => void)[] = [];
      const release = () => {
        if (released) return;
        released = true;
        subscriptions.delete(release);
        for (const off of cleanups.splice(0).reverse()) { try { off(); } catch { /* Released. */ } }
      };
      try {
        const offGrant = grant.subscribe(() => { if (!released) listener(); });
        if (typeof offGrant !== "function") throw new Error("Missing capture cleanup");
        cleanups.push(offGrant, onCaptureInvalidated(derived, () => {
          if (!released) listener();
          release();
        }));
        if (!released) {
          if (!alive || syntheticCaptureGrant(capability) !== grant) { listener(); release(); }
          else { subscriptions.add(release); return release; }
        }
        return () => {};
      } catch {
        release(); listener(); return () => {};
      }
    },
  });

  const stillValid = () => alive && syntheticCaptureGrant(capability) === grant &&
    syntheticCaptureGrant(derived) !== undefined && profileAllowed(profile);

  const stop = () => {
    if (!alive) return;
    alive = false;
    for (const controller of [...running]) controller.abort(abortError());
    running.clear();
    try { releaseInvalidated(); } catch { /* Already detached. */ }
    try { releaseDerived(); } catch { /* Already detached. */ }
    releaseInvalidated = () => {};
    releaseDerived = () => {};
    for (const release of [...subscriptions]) release();
    subscriptions.clear();
    invalidateCaptureCapability(derived);
  };

  const recognizer: LocalRecognizer = {
    async recognize(image, signal) {
      if (!stillValid()) throw abortError();
      signal.throwIfAborted();
      const controller = new AbortController();
      running.add(controller);
      const relay = () => { if (!controller.signal.aborted) controller.abort(signal.reason); };
      signal.addEventListener("abort", relay, { once: true });
      let onAbort: (() => void) | undefined;
      try {
        const job = adapter.recognize(image, controller.signal);
        const value = await new Promise<string>((resolve, reject) => {
          let settled = false;
          const finish = (fn: () => void) => { if (!settled) { settled = true; fn(); } };
          onAbort = () => finish(() => reject(controller.signal.reason ?? abortError()));
          if (controller.signal.aborted) onAbort();
          else controller.signal.addEventListener("abort", onAbort, { once: true });
          Promise.resolve(job).then((text) => finish(() => resolve(text)),
            (error) => finish(() => reject(error)));
        });
        if (!stillValid() || controller.signal.aborted) throw abortError();
        return value;
      } finally {
        if (onAbort) controller.signal.removeEventListener("abort", onAbort);
        signal.removeEventListener("abort", relay);
        running.delete(controller);
      }
    },
  };

  const binding: SessionOcrBinding = Object.freeze({
    scope: frozenScope, capability: derived, profile, recognizer,
    clipboard: approval.clipboard, audit: approval.audit,
  });

  releaseInvalidated = onCaptureInvalidated(capability, () => {
    if (!alive) return;
    stop();
    onRevoked();
  });
  if (!alive) return undefined;
  releaseDerived = onCaptureInvalidated(derived, () => {
    if (!alive) return;
    stop();
    onRevoked();
  });
  if (!alive) return undefined;
  return { approval, binding, alive: () => alive, dispose: stop };
}

/** Produces lifecycle-bound OCR bindings from the current approved live capture scope. */
export function createOfflineOcrProvider(
  source: OfflineOcrApprovalSource, detector?: PlatformOfflineTextDetector,
): OfflineOcrProvider {
  const adapter = platformOcrAdapter(detector);
  const listeners = new Set<() => void>();
  let disposed = false, sourceReady = false, profileReady = false;
  let sourceOff: (() => void) | undefined, profileOff: (() => void) | undefined;
  let subscribedProfile: OcrProfileSource | undefined;
  let active: Active | undefined, published: SessionOcrBinding | undefined;
  let waitingGrant: Grants | undefined, waitingOff: (() => void) | undefined;
  let refreshing = false, dirty = false;

  function release(off: (() => void) | undefined) {
    try { off?.(); } catch { /* Already released. */ }
  }
  function notify() {
    for (const listener of [...listeners]) { try { listener(); } catch { /* Isolated subscriber. */ } }
  }
  function publish(next: SessionOcrBinding | undefined) {
    if (published === next) return;
    published = next;
    notify();
  }
  function syncProfile(next: OfflineOcrApproval | undefined) {
    const profile = next?.profile;
    if (profile === subscribedProfile) return;
    release(profileOff);
    profileOff = undefined;
    subscribedProfile = profile;
    profileReady = false;
    if (!profile || typeof profile !== "object" || typeof profile.subscribe !== "function") return;
    try {
      const off = profile.subscribe(refresh);
      if (typeof off === "function") { profileOff = off; profileReady = true; }
    } catch { /* A closed profile boundary keeps OCR unavailable. */ }
  }
  function grantCandidate(next: OfflineOcrApproval | undefined): GrantCandidate | undefined {
    if (!next || !profileReady || next.profile !== subscribedProfile) return;
    try {
      const { scope, capability, profile } = next;
      if (!validScope(scope) || !capability || !profile ||
          typeof profile.current !== "function" || typeof profile.subscribe !== "function" ||
          !profileAllowed(profile)) return;
      const grant = syntheticCaptureGrant(capability);
      if (!grant || !grant.canvas || !validScope(grant.scope) || !sameScope(scope, grant.scope)) return;
      return { approval: next, grant };
    } catch { return; }
  }
  function grantFor(candidate: GrantCandidate | undefined): Grants | undefined {
    if (!candidate) return;
    try {
      const { approval: next, grant } = candidate;
      const state = grant.current();
      if (!state) return;
      return captureDenial(next.scope, grant.canvas, { ...state, copyModule: "allow", copyPolicy: "allow" })
        ? undefined : grant;
    } catch { return; }
  }
  function syncGrantWatch(candidate: GrantCandidate | undefined) {
    const grant = active ? undefined : candidate?.grant;
    if (grant === waitingGrant) return;
    release(waitingOff);
    waitingOff = undefined;
    waitingGrant = grant;
    if (!grant) return;
    try {
      const off = grant.subscribe(refresh);
      if (typeof off === "function") waitingOff = off;
    } catch { /* An unobservable grant still refreshes on approval updates. */ }
  }
  function discard() {
    const previous = active;
    active = undefined;
    try { previous?.dispose(); } catch { /* Already closed. */ }
  }
  function reconcile() {
    if (!sourceReady) { discard(); syncGrantWatch(undefined); publish(undefined); return; }
    let next: OfflineOcrApproval | undefined;
    try { next = source.getSnapshot(); } catch { next = undefined; }
    syncProfile(next);
    const candidate = grantCandidate(next);
    const grant = grantFor(candidate);
    if (active && next && grant && active.approval === next && active.alive()) {
      syncGrantWatch(undefined);
      publish(active.binding);
      return;
    }
    discard();
    if (next && grant && adapter) {
      let created: Active | undefined;
      created = createActive(next, grant, adapter, () => {
        if (created && active === created) refresh();
      });
      if (created) { active = created; syncGrantWatch(undefined); publish(created.binding); return; }
    }
    syncGrantWatch(candidate);
    publish(undefined);
  }
  function refresh() {
    if (disposed) return;
    if (refreshing) { dirty = true; return; }
    refreshing = true;
    try {
      do {
        dirty = false;
        try { reconcile(); } catch { discard(); publish(undefined); }
      } while (dirty && !disposed);
    } finally { refreshing = false; }
  }

  const provider: OfflineOcrProvider = {
    getBinding: () => active?.binding,
    subscribe(changed) {
      if (disposed) return () => {};
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      discard();
      release(waitingOff);
      waitingOff = undefined;
      waitingGrant = undefined;
      release(profileOff);
      profileOff = undefined;
      subscribedProfile = undefined;
      profileReady = false;
      release(sourceOff);
      sourceOff = undefined;
      sourceReady = false;
      if (published !== undefined) { published = undefined; notify(); }
      listeners.clear();
    },
  };

  try {
    const off = source.subscribe(refresh);
    if (typeof off === "function") { sourceOff = off; sourceReady = true; }
  } catch { /* An unobservable approval source produces no binding. */ }
  refresh();
  return provider;
}
