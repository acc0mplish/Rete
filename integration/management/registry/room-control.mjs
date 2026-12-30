import { KeyObject, randomUUID } from "node:crypto";
import { verifyRoomApproval } from "./room-approval.mjs";
import { createRoomControlTimeline } from "./room-control-timeline.mjs";
import { createRoomHostHistory, readerLossReason, snapshotRoomReaders } from "./room-host-history.mjs";
import { createRoomReceipts } from "./room-receipts.mjs";

// Keep the synthetic registry aligned with the five room gates in #119.
const GATE_KEYS = Object.freeze(["includedInBuild", "enabled", "organizationAllows", "entitled", "supportsViewOnly"]);
function gatesAllow(gates) {
  try {
    const snapshot = GATE_KEYS.map(key => gates?.[key]);
    return snapshot.every(value => value === true);
  } catch {
    return false;
  }
}

export function openSyntheticRoomControl({ hostOptIn, gates, hostApprovalKey, clock, trustedReader }) {
  if (hostOptIn !== true || !gatesAllow(gates) || typeof trustedReader !== "function") return;
  if (!(hostApprovalKey instanceof KeyObject) || hostApprovalKey.type !== "public" ||
      hostApprovalKey.asymmetricKeyType !== "ed25519" || typeof clock !== "function") {
    throw new TypeError("Expected a synthetic host approval public key and clock");
  }
  const roomId = randomUUID();
  // Only the host adapter resolves current #119 readers. Never trust a caller's snapshot.
  const members = new Map();
  const retired = new WeakSet();
  const receipts = createRoomReceipts();
  const audit = createRoomHostHistory();
  const timeline = createRoomControlTimeline(audit.admission);
  let generation = 0, lastTime = 0, owner;
  let closed = false, refreshing = false, sampling = false;
  function advance(event) {
    generation += 1;
    receipts.record(event, generation);
    if (generation === Number.MAX_SAFE_INTEGER) close("generation-exhausted");
  }
  function transition(next, result) {
    audit.transition(owner?.membership, next?.membership, lastTime, result);
    timeline.transition(owner?.membership, next?.membership, lastTime, result);
    owner = next;
  }
  function close(event) {
    if (closed) return;
    closed = true;
    transition(undefined, event);
    audit.end(lastTime, event);
    members.clear();
    receipts.record(event, generation);
  }
  function currentReader(viewer) {
    try {
      const reader = trustedReader(viewer);
      const membership = reader?.membership;
      if (membership?.viewer === viewer && membership.scope === "view-only" &&
          Number.isSafeInteger(membership.generation) && membership.generation > 0 &&
          !retired.has(reader)) {
        const { cause } = reader.snapshot();
        return cause === null ? { reader } : { inactive: reader, cause };
      }
    } catch {
      close("reader-unavailable");
    }
    return {};
  }
  function detach(viewer, reader, reason, auditReason = reason) {
    retired.add(reader);
    members.delete(viewer);
    if (owner?.membership === reader.membership) transition(undefined, reason);
    audit.leave(reader.membership, lastTime, auditReason);
    advance(reason);
  }
  function refresh(candidate, slot, admission = false) {
    if (closed) return;
    if (refreshing) return close("reader-unavailable");
    refreshing = true;
    const version = generation;
    try {
      if (admission && owner) {
        const at = sampleTime();
        if (closed) return;
        const { grant, token, expiresAt } = owner;
        if (at < expiresAt && verifyRoomApproval(hostApprovalKey, token, grant, at) !== expiresAt) {
          return close("approval-invalid");
        }
      }
      const now = inspectReaders(candidate, slot);
      if (!closed && version === generation) return now;
      transition(undefined, "reader-invalidated");
    } finally {
      refreshing = false;
    }
  }
  function sampleTime() {
    if (sampling) return close("clock-invalid");
    sampling = true;
    try {
      const now = clock();
      if (!Number.isSafeInteger(now) || now < lastTime) return close("clock-invalid");
      return lastTime = now;
    } catch {
      close("clock-invalid");
    } finally {
      sampling = false;
    }
  }
  const closeNow = reason => { if (!closed && sampleTime() !== undefined) close(reason); };
  function inspectReaders(candidate, slot) {
    if (sampleTime() === undefined || closed) return;
    // Reject a lost incumbent before consulting peers or considering a transfer.
    if (owner) {
      const viewer = owner.grant.viewer;
      const reader = members.get(viewer);
      const current = currentReader(viewer);
      if (current.reader !== reader) {
        if (!closed) detach(viewer, reader, "reader-invalidated",
          readerLossReason(current.reader !== undefined, current.inactive === reader ? current.cause : null));
        return;
      }
      if (closed) return;
      if (sampleTime() === undefined || closed) return;
      if (owner.expiresAt <= lastTime) return expireOwner();
    }
    const snapshot = snapshotRoomReaders(members, owner?.grant.viewer, candidate, slot,
      currentReader, () => closed, () => close("reader-unavailable"));
    if (!snapshot || closed) return;
    // Commit boundary. The final clock is pure. No resolver runs after it.
    const at = sampleTime();
    if (closed || at === undefined) return;
    for (const { viewer, reader, valid, auditReason } of snapshot.members) {
      if (!valid) detach(viewer, reader, "reader-invalidated", auditReason);
      if (closed) return;
    }
    if (owner && owner.expiresAt <= at) return expireOwner();
    return snapshot.accepted ? at : undefined;
  }
  function expireOwner() { transition(undefined, "expired"); advance("expired"); }
  function demoteAll() {
    if (refresh() === undefined) return false;
    transition(undefined, "revoked");
    audit.demote(lastTime);
    advance("revoked");
    return !closed;
  }
  const isMember = membership => [...members.values()].some(reader => reader.membership === membership);
  const scope = membership => Object.freeze({ roomId, generation, viewer: membership.viewer });
  return Object.freeze({
    join(reader) {
      const viewer = reader?.membership?.viewer;
      if ((viewer !== 1 && viewer !== 2 && viewer !== 3) || refresh(reader, viewer) === undefined) return;
      // A rejoin must invalidate approvals issued to the previous incarnation.
      advance("joined");
      if (closed) return;
      members.set(viewer, reader);
      timeline.join(reader.membership);
      audit.enter(reader.membership, lastTime);
      return reader.membership;
    },
    propose(membership) {
      if (refresh() === undefined || !isMember(membership) || owner?.membership === membership) return;
      return scope(membership);
    },
    approve(membership, token) {
      const now = refresh();
      if (now === undefined || !isMember(membership) || owner?.membership === membership) return false;
      const grant = scope(membership);
      const expiresAt = verifyRoomApproval(hostApprovalKey, token, grant, now);
      if (expiresAt === undefined) return false;
      transition(Object.freeze({ membership, expiresAt, grant, token }), "approved");
      advance("approved");
      return !closed;
    },
    canControl(membership) {
      return refresh() !== undefined && isMember(membership) && owner?.membership === membership;
    },
    remove(membership, reason) {
      // A peer departure invalidates approvals, but cannot veto a removal.
      refresh();
      if (closed || !isMember(membership) ||
          (reason !== "departed" && reason !== "revoked")) return false;
      detach(membership.viewer, members.get(membership.viewer), reason);
      return true;
    },
    updateGates(nextGates) {
      if (!gatesAllow(nextGates)) closeNow("gate-denied");
      else refresh();
    },
    demoteAll,
    demote: demoteAll,
    close: () => closeNow("host-closed"),
    admitTestAction(membership, sequence) {
      if (refreshing) {
        close("reader-unavailable");
        return false;
      }
      if (closed) return sampleTime() !== undefined && timeline.admit(membership, sequence, lastTime, false);
      const now = refresh(undefined, undefined, true);
      const allowed = now !== undefined && owner !== undefined && owner.membership === membership;
      return timeline.admit(membership, sequence, lastTime, allowed);
    },
    timeline(membership) { refresh(); return timeline.read(membership); },
    history() { refresh(); return receipts.read(); },
    hostHistory() { refresh(); return audit.read(); },
  });
}
