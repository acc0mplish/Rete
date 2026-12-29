import {
  createLocalProtection, protections, releaseResources,
  type Protection, type ProtectionSignal, type ReleaseResource,
} from "./local-protection.ts";
import { createProtectionDelivery } from "./protection-delivery.ts";

type Phase = "idle" | "pending" | "confirmed" | "unsupported" | "denied" |
  "revoked" | "onsite" | "disconnected";
type Decision = "undecided" | "blocked" | "awaitingRelease" | "allowed";

export function createProtectionSession(adapter = createLocalProtection()) {
  let id: number | undefined;
  let phase: Phase = "idle";
  let signals: Partial<Record<Protection, ProtectionSignal>> = {};
  let cleanup: "none" | "pending" | "confirmed" = "none";
  const acknowledged = new Set<ReleaseResource>();
  const delivery = createProtectionDelivery();
  let lateSignal = false;
  let closed = false;
  let onsite = false;
  let revoked = false;
  let lockRequested = false;
  let lockConditions = { policyAllows: false, onsiteAllows: false };
  const listeners = new Set<() => void>();

  function snapshot() {
    const exitLock: Decision = !closed ? "undecided"
      : !lockRequested || !lockConditions.policyAllows || !lockConditions.onsiteAllows || onsite || revoked
        ? "blocked" : cleanup === "pending" ? "awaitingRelease" : "allowed";
    return {
      phase,
      signals: { ...signals },
      cleanup,
      releaseAcknowledgements: [...acknowledged],
      queuedActions: delivery.size,
      lateSignal,
      canApproveLock: !closed && !onsite && !revoked && lockConditions.policyAllows && lockConditions.onsiteAllows,
      canRequest: !closed && !onsite && !revoked && id === undefined,
      canAct: !closed && phase === "confirmed",
      canEnd: !closed,
      canReleaseOnsite: !closed && !onsite,
      exitLock,
    };
  }

  let current = snapshot();

  function publish() {
    current = snapshot();
    for (const listener of listeners) listener();
  }

  function release() {
    delivery.cancel();
    if (id === undefined || cleanup === "pending") return;
    cleanup = "pending";
    adapter.release(id);
  }

  function deliver(requestId: number, ticket: symbol) {
    return current.canAct && id === requestId && delivery.take(requestId, ticket) &&
      adapter.simulateSensitiveAction(requestId);
  }

  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    request(humanApproved: boolean) {
      if (humanApproved !== true || !current.canRequest) return undefined;
      id = adapter.request();
      if (id === undefined) return undefined;
      signals = {};
      acknowledged.clear();
      delivery.open(id);
      cleanup = "none";
      lateSignal = false;
      phase = "pending";
      publish();
      return id;
    },
    signal(requestId: number, protection: Protection, signal: ProtectionSignal) {
      if (id !== requestId || !adapter.signal(requestId, protection, signal)) return false;
      if (cleanup === "pending") {
        lateSignal = true;
        publish();
        return true;
      }
      signals = { ...signals, [protection]: signal };
      if (signal !== "confirmed") {
        phase = signal;
        release();
      } else if (protections.every((kind) => signals[kind] === "confirmed")) {
        phase = "confirmed";
      }
      publish();
      return true;
    },
    runSensitiveAction() {
      if (!current.canAct || id === undefined) return false;
      const ticket = delivery.enqueue(id);
      return ticket !== undefined && deliver(id, ticket);
    },
    enqueueSensitiveAction(requestId: number) {
      const ticket = delivery.enqueue(requestId);
      if (ticket !== undefined) publish();
      return ticket;
    },
    deliverSensitiveAction(requestId: number, ticket: symbol) {
      if (!current.canAct || id !== requestId) return false;
      const delivered = deliver(requestId, ticket);
      publish();
      return delivered;
    },
    expire(requestId: number) {
      if (id !== requestId || phase !== "pending" || cleanup === "pending") return false;
      phase = "unsupported";
      release();
      publish();
      return true;
    },
    revoke() {
      revoked = true;
      if (!closed && !onsite) phase = "revoked";
      release();
      publish();
    },
    releaseOnsite() {
      onsite = true;
      if (!closed) phase = "onsite";
      release();
      publish();
    },
    setExitLockConditions(policyAllows: boolean, onsiteAllows: boolean) {
      lockConditions = { policyAllows: policyAllows === true, onsiteAllows: onsiteAllows === true };
      if (closed && (!lockConditions.policyAllows || !lockConditions.onsiteAllows)) lockRequested = false;
      publish();
    },
    end(humanApprovedLock = false) {
      if (closed) return;
      lockRequested = humanApprovedLock === true && lockConditions.policyAllows && lockConditions.onsiteAllows;
      closed = true;
      phase = "disconnected";
      release();
      publish();
    },
    acknowledgeRelease(requestId: number, resource?: ReleaseResource) {
      if (id !== requestId || cleanup !== "pending" || resource === undefined ||
          !adapter.acknowledgeRelease(requestId, resource)) return false;
      acknowledged.add(resource);
      if (releaseResources.every((kind) => acknowledged.has(kind))) {
        id = undefined;
        cleanup = "confirmed";
        signals = {};
      }
      publish();
      return true;
    },
  };
}

export type ProtectionSession = ReturnType<typeof createProtectionSession>;
