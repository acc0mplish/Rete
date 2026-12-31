import {
  createTransportSessionPower, type SessionPowerAuthority, type SessionPowerTransport,
} from "./session-power-adapter.ts";
import { samePowerScope, type SessionPowerScope } from "./session-power-policy.ts";

export type SessionLifecycle = {
  readonly state: string;
  readonly qualityConnection?: number | null;
  readonly transportEpoch?: number;
  readonly viewOnly?: boolean;
  readonly viewOnlyPending?: boolean;
  readonly viewOnlyLocked?: boolean;
  subscribe(listener: () => void): () => void;
};

function lifecycle(session: object): SessionLifecycle | undefined {
  const candidate = session as Partial<SessionLifecycle>;
  return typeof candidate.state === "string" && typeof candidate.subscribe === "function"
    ? candidate as SessionLifecycle : undefined;
}

let nextBindingId = 0;

/**
 * The trusted session owner creates one binding per authenticated connection scope
 * and ends it on teardown, even while no toolbar is mounted. Authority must publish
 * changes synchronously. Retain the binding to retry an ambiguous release.
 */
export function bindSessionPower(
  session: object,
  scope: SessionPowerScope,
  authority?: SessionPowerAuthority,
  transport?: SessionPowerTransport,
) {
  if (!authority || !transport) return null;

  const expected = Object.freeze({ ...scope });
  let replaced = false;
  const controller = createTransportSessionPower({
    read() {
      if (replaced) return null;
      const state = authority.read();
      if (state && !samePowerScope(expected, state.scope)) replaced = true;
      return replaced ? null : state;
    },
    subscribe: listener => authority.subscribe(listener),
  }, transport);

  const view = lifecycle(session);
  return Object.freeze({
    id: ++nextBindingId,
    lifecycle: view,
    qualityConnection: view?.qualityConnection,
    transportEpoch: view?.transportEpoch,
    controllerFor(current: object) {
      return current === session ? controller : undefined;
    },
    async end() {
      await controller.end();
      if (controller.getSnapshot().phase === "releasing") await new Promise<void>(resolve => {
        const unsubscribe = controller.subscribe(() => {
          if (controller.getSnapshot().phase === "releasing") return;
          unsubscribe();
          resolve();
        });
      });
      return controller.getSnapshot().phase !== "releaseFailed";
    },
    retryRelease: controller.retryRelease,
  });
}

export type SessionPowerBinding = NonNullable<ReturnType<typeof bindSessionPower>>;
export type SessionPowerOwner = Readonly<{ session: object; binding?: SessionPowerBinding | null }>;
