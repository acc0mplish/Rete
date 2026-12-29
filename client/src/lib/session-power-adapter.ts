import { createSessionPower, type SessionPowerAdapter } from "./session-power.ts";
import {
  authorizedPowerContext, samePowerScope, type SessionPowerAuthorityState, type SessionPowerScope,
} from "./session-power-policy.ts";

/** Session owner supplies authenticated, current state and synchronous change notifications. */
export interface SessionPowerAuthority {
  read(): SessionPowerAuthorityState | null;
  subscribe(onChange: () => void): () => void;
}

type LeaseDetails = Readonly<{ scope: SessionPowerScope; leaseId: string }>;

/** In-process boundary for an existing session transport. No wire commands are defined here. */
export interface SessionPowerTransport {
  /** Validate current scope at the host. Failure must leave no grant outstanding. */
  acquire(scope: SessionPowerScope): Promise<Readonly<{ leaseId: string }>>;
  /** Release exactly this grant, including after scope changes. A retry must be idempotent. */
  release(lease: LeaseDetails): Promise<void>;
}

export function createTransportSessionPower(
  authority: SessionPowerAuthority,
  transport?: SessionPowerTransport,
) {
  if (!transport) return createSessionPower();

  let readRevision = 0;
  const read = () => {
    const revision = ++readRevision;
    try {
      const context = authorizedPowerContext(authority.read());
      return revision === readRevision ? context : null;
    } catch {
      return null;
    }
  };
  const adapter: SessionPowerAdapter = {
    authority: { read, subscribe: listener => authority.subscribe(listener) },
    async acquire(scope, isCurrent) {
      const current = read();
      if (current?.access !== "allowed" || !samePowerScope(current.scope, scope) || !isCurrent()) {
        throw new Error("Session sleep hold is unavailable");
      }
      let details: LeaseDetails;
      try {
        const revision = readRevision;
        const acquire = transport.acquire;
        if (revision !== readRevision || !isCurrent()) throw new Error();
        const { leaseId } = await Reflect.apply(acquire, transport, [scope]);
        if (typeof leaseId !== "string" || !leaseId.trim()) throw new Error();
        details = Object.freeze({ scope, leaseId });
      } catch {
        throw new Error("Could not acquire session sleep hold");
      }
      return {
        async release() {
          try {
            await transport.release(details);
          } catch {
            throw new Error("Could not release session sleep hold");
          }
        },
      };
    },
  };
  return createSessionPower(adapter);
}
