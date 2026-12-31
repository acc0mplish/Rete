import {
  createLiveSurfaceProvider,
  type LiveSurfaceApproval,
  type LiveSurfaceApprovalSource,
  type LiveSurfaceSession,
} from "./live-surface-provider.ts";
import {
  createRemotePowerProvider,
  type RemotePowerProviderOptions,
  type RemotePowerSession,
  type RemoteSessionPowerProvider,
} from "./remote-power-provider.ts";
import {
  composeSessionServices,
  type SessionServicesProvider,
} from "./session-services.ts";

/** Structural session shape shared by surface and power hosts; RemoteSession satisfies this. */
export type RemoteSession = LiveSurfaceSession & RemotePowerSession;

/** Host registration hook. Returns the host's own unregister cleanup. */
export type Register = (
  session: RemoteSession,
  options: { services: SessionServicesProvider; dispose: () => void },
) => () => void;

export type SessionPowerDependencies = Pick<RemotePowerProviderOptions, "consent" | "remote" | "transport"> & {
  /** Called when stop and its single retry both fail to release the remote lease. */
  onReleaseFailure?: () => void;
};

export type SessionVisualsOptions = {
  approval?: LiveSurfaceApprovalSource;
  power?: SessionPowerDependencies;
};

function once(cleanup: () => void): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    cleanup();
  };
}

/** Pin every approval snapshot to the exact session object; foreign session approvals are withdrawn. */
function pinApprovalSource(session: RemoteSession, source: LiveSurfaceApprovalSource): LiveSurfaceApprovalSource {
  if (!source || typeof source !== "object"
    || typeof source.getSnapshot !== "function" || typeof source.subscribe !== "function") {
    throw new TypeError("Missing trusted live surface approval source");
  }
  return Object.freeze({
    getSnapshot(): LiveSurfaceApproval | null | undefined {
      const value = source.getSnapshot();
      return value && typeof value === "object" && value.session === session ? value : null;
    },
    subscribe(listener: () => void): () => void {
      const off = source.subscribe(listener);
      if (typeof off !== "function") throw new TypeError("Missing approval subscription cleanup");
      return off;
    },
  });
}

function registerServices(
  session: RemoteSession,
  services: SessionServicesProvider,
  dispose: () => void,
  register: Register,
): () => void {
  let unregister: () => void;
  try {
    if (typeof register !== "function") throw new TypeError("Missing session services register");
    const result = register(session, { services, dispose });
    if (typeof result !== "function") throw new TypeError("Register must return an unregister function");
    unregister = result;
  } catch (error) {
    dispose();
    throw error;
  }
  return once(() => {
    try {
      unregister();
    } finally {
      dispose();
    }
  });
}

function stopPower(provider: RemoteSessionPowerProvider, onReleaseFailure?: () => void): void {
  let retried = false;
  const fail = () => {
    try {
      onReleaseFailure?.();
    } catch {
      // Reporting a lost lease must not escape teardown.
    }
  };
  const retry = () => {
    if (retried) return;
    retried = true;
    let release: Promise<boolean>;
    try {
      release = Promise.resolve(provider.retryRelease());
    } catch {
      fail();
      return;
    }
    void release.then((released) => {
      if (!released) fail();
    }, fail);
  };
  let stopped: Promise<boolean>;
  try {
    stopped = Promise.resolve(provider.stop());
  } catch {
    retry();
    return;
  }
  void stopped.then((released) => {
    if (!released) retry();
  }, retry);
}

function createPowerProvider(session: RemoteSession, power: SessionPowerDependencies): RemoteSessionPowerProvider {
  return createRemotePowerProvider({
    session,
    qualityConnection: session.qualityConnection,
    transportEpoch: session.transportEpoch,
    consent: power.consent,
    remote: power.remote,
    transport: power.transport,
  });
}

/**
 * Attach the live-surface provider for one exact session using the supplied
 * host approval. The returned cleanup releases the host registration and the
 * provider exactly once, including when registration throws.
 */
export function attachSessionSurface(
  session: RemoteSession,
  approval: LiveSurfaceApprovalSource,
  register: Register,
): () => void {
  const provider = createLiveSurfaceProvider({ session, approval: pinApprovalSource(session, approval) });
  const dispose = once(() => {
    provider.dispose();
  });
  return registerServices(session, provider, dispose, register);
}

/**
 * Attach the remote-power provider for one exact session. Consent comes only
 * from the supplied host decision; teardown calls stop exactly once.
 */
export function attachSessionPower(
  session: RemoteSession,
  dependencies: SessionPowerDependencies,
  register: Register,
): () => void {
  const provider = createPowerProvider(session, dependencies);
  const dispose = once(() => {
    stopPower(provider, dependencies.onReleaseFailure);
  });
  return registerServices(session, provider, dispose, register);
}

/**
 * Attach the approved surface and/or remote power for one session as a single
 * composed services provider. Any creation or registration failure, and any
 * unregister, disposes every created service once.
 */
export function attachSessionVisuals(
  session: RemoteSession,
  options: SessionVisualsOptions,
  register: Register,
): () => void {
  const steps: (() => void)[] = [];
  const cleanup = once(() => {
    for (const step of steps.splice(0).reverse()) {
      try {
        step();
      } catch {
        // Keep releasing independent services.
      }
    }
  });
  try {
    const providers: SessionServicesProvider[] = [];
    if (options?.approval) {
      const surface = createLiveSurfaceProvider({
        session,
        approval: pinApprovalSource(session, options.approval),
      });
      steps.push(() => {
        surface.dispose();
      });
      providers.push(surface);
    }
    if (options?.power) {
      const powerOptions = options.power;
      const power = createPowerProvider(session, powerOptions);
      steps.push(() => {
        stopPower(power, powerOptions.onReleaseFailure);
      });
      providers.push(power);
    }
    const services = composeSessionServices(...providers);
    return registerServices(session, services, cleanup, register);
  } catch (error) {
    cleanup();
    throw error;
  }
}
