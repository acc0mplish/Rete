import { syntheticCaptureGrant, type CaptureCapability, type CaptureScope } from "./capture-access.ts";
import {
  createOfflineOcrProvider,
  type OfflineOcrApproval,
  type OfflineOcrApprovalSource,
  type PlatformOfflineTextDetector,
} from "./offline-ocr-provider.ts";
import type { OcrProfile, OcrProfileSource } from "./ocr-profile.ts";
import type { OcrOptions } from "./screen-ocr.ts";
import type { HostCaptureGrant, HostCaptureGrantSource } from "./session-capture-approval.ts";
import type {
  SessionServicesSession,
  SessionServicesSnapshot,
} from "./session-services.ts";
import type { SessionOcrBinding } from "../components/ScreenOcrSession.ts";
import { createLocalTesseractDetector } from "./local-tesseract-detector.ts";
import {
  getSessionOcrHost,
  type SessionOcrHostConfig,
  type SessionToolServicesProvider,
} from "./session-tool-host.ts";

export type SessionOcrToolSession = {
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

export type SessionOcrToolOptions = Readonly<{
  session: SessionOcrToolSession;
  /** Host-issued capture approval; absent means no approved screen yet. */
  approval?: HostCaptureGrantSource;
  /** Trusted per-session configuration; defaults to the installed session tool host. */
  host?: SessionOcrHostConfig;
}>;

const LOCAL_OCR_PROFILE: OcrProfile = {
  enabled: true,
  organizationAllows: true,
  licenseAllows: true,
  localRecognitionAvailable: true,
};

const LOCAL_OCR_PROFILE_SOURCE: OcrProfileSource = {
  current: () => LOCAL_OCR_PROFILE,
  subscribe: () => () => {},
};

function liveSession(session: SessionOcrToolSession): boolean {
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

function resolveDetector(config: SessionOcrHostConfig | undefined): PlatformOfflineTextDetector | undefined {
  if (!config || typeof config !== "object") return undefined;
  if (config.detector !== undefined) {
    const detector = config.detector as { detect?: unknown } | null;
    return detector && typeof detector.detect === "function" ? config.detector : undefined;
  }
  if (config.tesseract !== undefined) {
    try {
      return createLocalTesseractDetector(config.tesseract);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function createApprovalSource(
  session: SessionOcrToolSession,
  grants: HostCaptureGrantSource,
  profile: OcrProfileSource,
  clipboard: OcrOptions["clipboard"] | undefined,
  audit: OcrOptions["audit"] | undefined,
): OfflineOcrApprovalSource {
  let cachedCapability: CaptureCapability | undefined;
  let cachedScope: CaptureScope | undefined;
  let cachedProfile: OcrProfileSource | undefined;
  let cachedApproval: OfflineOcrApproval | undefined;

  function readGrant(): HostCaptureGrant | undefined {
    try {
      if (!liveSession(session)) return undefined;
      if (typeof session.id !== "string" || !session.id) return undefined;
      const hostGrant = grants.getSnapshot();
      if (!hostGrant || typeof hostGrant !== "object") return undefined;
      const { capability, scope } = hostGrant;
      if (!capability || !scope || typeof scope !== "object") return undefined;
      if (typeof scope.sessionId !== "string" || scope.sessionId !== session.id) return undefined;
      if (typeof scope.surfaceId !== "string" || !scope.surfaceId) return undefined;
      if (typeof scope.grantId !== "string" || !scope.grantId) return undefined;
      const grant = syntheticCaptureGrant(capability);
      if (!grant || grant.scope.sessionId !== scope.sessionId ||
          grant.scope.surfaceId !== scope.surfaceId || grant.scope.grantId !== scope.grantId) {
        return undefined;
      }
      return hostGrant;
    } catch {
      return undefined;
    }
  }

  function getSnapshot(): OfflineOcrApproval | undefined {
    const hostGrant = readGrant();
    if (!hostGrant) {
      cachedCapability = undefined;
      cachedScope = undefined;
      cachedProfile = undefined;
      cachedApproval = undefined;
      return undefined;
    }
    const { capability, scope } = hostGrant;
    if (
      cachedApproval && cachedCapability === capability && cachedProfile === profile &&
      cachedScope !== undefined && cachedScope.sessionId === scope.sessionId &&
      cachedScope.surfaceId === scope.surfaceId && cachedScope.grantId === scope.grantId
    ) {
      return cachedApproval;
    }
    cachedCapability = capability;
    cachedScope = scope;
    cachedProfile = profile;
    cachedApproval = Object.freeze({
      scope,
      capability,
      profile,
      ...(clipboard !== undefined ? { clipboard } : {}),
      ...(audit !== undefined ? { audit } : {}),
    });
    return cachedApproval;
  }

  return {
    getSnapshot,
    subscribe(changed) {
      if (typeof changed !== "function") return () => {};
      const listeners = new Set<() => void>();
      listeners.add(changed);
      const notify = () => {
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // One broken observer must not block the rest.
          }
        }
      };
      const stops: (() => void)[] = [];
      try {
        const offGrant = grants.subscribe(notify);
        if (typeof offGrant !== "function") throw new Error("Missing capture approval cleanup");
        stops.push(offGrant);
        if (typeof session.subscribe === "function") {
          try {
            const offSession = session.subscribe(notify);
            if (typeof offSession === "function") stops.push(offSession);
          } catch {
            // Reads still revalidate session liveness.
          }
        }
      } catch (error) {
        listeners.delete(changed);
        for (const stop of stops.splice(0).reverse()) {
          try {
            stop();
          } catch {
            // Continue releasing independent subscriptions.
          }
        }
        throw error;
      }
      return () => {
        listeners.delete(changed);
        for (const stop of stops.splice(0).reverse()) {
          try {
            stop();
          } catch {
            // Continue releasing independent subscriptions.
          }
        }
      };
    },
  };
}

/**
 * Adapt the host-issued capture grant and configured local detector into the
 * session OCR service slot. The provider emits no binding before host approval,
 * when the session is inactive, when the profile denies OCR, or when no local
 * detector is configured.
 */
export function createSessionOcrToolProvider(options: SessionOcrToolOptions): SessionToolServicesProvider {
  const { session } = options;
  if (!session || typeof session !== "object") throw new TypeError("Missing OCR session");
  const configured = options.host !== undefined ? options.host : getSessionOcrHost(session);
  const host = configured && typeof configured === "object" ? configured : undefined;
  const profile = host?.profile === undefined ? LOCAL_OCR_PROFILE_SOURCE : host.profile;
  const detector = resolveDetector(host);
  const approval = options.approval;
  const approvalSource = detector && approval &&
      typeof approval.getSnapshot === "function" && typeof approval.subscribe === "function"
    ? createApprovalSource(session, approval, profile, host?.clipboard, host?.audit)
    : undefined;
  const offline = approvalSource && detector
    ? createOfflineOcrProvider(approvalSource, detector)
    : undefined;

  const listeners = new Set<() => void>();
  const stops: (() => void)[] = [];
  let disposed = false;
  let cachedKey: {
    session: SessionServicesSession;
    qualityConnection: unknown;
    transportEpoch: unknown;
    ocr: SessionOcrBinding | undefined;
  } | undefined;
  let cachedSnapshot: SessionServicesSnapshot | null | undefined;

  function compute(): SessionServicesSnapshot | null {
    if (disposed) return null;
    if (!liveSession(session)) {
      cachedKey = undefined;
      cachedSnapshot = null;
      return null;
    }
    let binding: SessionOcrBinding | undefined;
    if (offline) {
      try {
        binding = offline.getBinding();
      } catch {
        binding = undefined;
      }
    }
    if (binding && (typeof session.id !== "string" || !session.id ||
        binding.scope.sessionId !== session.id)) {
      binding = undefined;
    }
    const baseSession = session as unknown as SessionServicesSession;
    const qualityConnection = session.qualityConnection;
    const transportEpoch = session.transportEpoch;
    if (
      cachedKey && cachedKey.session === baseSession &&
      cachedKey.qualityConnection === qualityConnection &&
      cachedKey.transportEpoch === transportEpoch && cachedKey.ocr === binding
    ) {
      return cachedSnapshot ?? null;
    }
    cachedKey = { session: baseSession, qualityConnection, transportEpoch, ocr: binding };
    cachedSnapshot = Object.freeze({
      session: baseSession,
      qualityConnection,
      transportEpoch,
      ...(binding ? { ocr: binding } : {}),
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

  if (offline) {
    try {
      const off = offline.subscribe(reconcile);
      if (typeof off === "function") stops.push(off);
    } catch {
      // Without change notifications the provider still revalidates on reads.
    }
  }
  if (typeof session.subscribe === "function") {
    try {
      const off = session.subscribe(() => {
        if (!disposed) reconcile();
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
        offline?.dispose();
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
