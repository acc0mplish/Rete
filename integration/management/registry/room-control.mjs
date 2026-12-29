import { KeyObject, randomUUID } from "node:crypto";
import { verifyRoomApproval } from "./room-approval.mjs";
import { createRoomReceipts } from "./room-receipts.mjs";

// Keep the synthetic registry aligned with the five room gates in #119.
const GATE_KEYS = Object.freeze([
  "includedInBuild", "enabled", "organizationAllows", "entitled", "supportsViewOnly",
]);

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
  let generation = 0;
  let lastTime = 0;
  let owner;
  let closed = false;

  function advance(event) {
    generation += 1;
    receipts.record(event, generation);
    if (generation === Number.MAX_SAFE_INTEGER) close("generation-exhausted");
  }

  function close(event) {
    if (closed) return;
    closed = true;
    owner = undefined;
    members.clear();
    receipts.record(event, generation);
  }

  function currentReader(viewer) {
    try {
      const reader = trustedReader(viewer);
      const membership = reader?.membership;
      if (membership?.viewer === viewer && membership.scope === "view-only" &&
          Number.isSafeInteger(membership.generation) && membership.generation > 0 &&
          !retired.has(reader) && reader.snapshot().cause === null) return reader;
    } catch {
      close("reader-unavailable");
    }
  }

  function detach(viewer, reader, reason) {
    retired.add(reader);
    members.delete(viewer);
    if (owner?.membership === reader.membership) owner = undefined;
    advance(reason);
  }

  let refreshing = false;
  function refresh(candidate, slot) {
    if (closed) return;
    if (refreshing) return close("reader-unavailable");
    refreshing = true;
    const version = generation;
    try {
      const now = inspectReaders(candidate, slot);
      if (!closed && version === generation) return now;
      owner = undefined;
    } finally {
      refreshing = false;
    }
  }

  function inspectReaders(candidate, slot) {
    let now;
    try {
      now = clock();
    } catch {
      close("clock-invalid");
      return;
    }
    if (closed) return;
    if (!Number.isSafeInteger(now) || now < lastTime) {
      close("clock-invalid");
      return;
    }
    lastTime = now;
    for (const [viewer, reader] of members) {
      const current = currentReader(viewer);
      if (closed) return;
      if (current !== reader) detach(viewer, reader, "reader-invalidated");
      if (closed) return;
    }
    if (candidate && (members.has(slot) || currentReader(slot) !== candidate || closed)) return;
    if (owner) {
      const viewer = owner.membership.viewer;
      const reader = members.get(viewer);
      const current = currentReader(viewer);
      if (closed) return;
      if (current !== reader) detach(viewer, reader, "reader-invalidated");
    }
    // A later adapter lookup can synchronously retire an earlier local reader.
    for (const [viewer, reader] of members) {
      try {
        const live = reader.snapshot().cause === null;
        if (closed) return;
        if (!live) detach(viewer, reader, "reader-invalidated");
      } catch {
        return close("reader-unavailable");
      }
    }
    if (owner && owner.expiresAt <= now) {
      owner = undefined;
      advance("expired");
    }
    return closed ? undefined : now;
  }

  function isMember(membership) {
    for (const reader of members.values()) {
      if (reader.membership === membership) return true;
    }
    return false;
  }

  function scope(membership) {
    return Object.freeze({ roomId, generation, viewer: membership.viewer });
  }

  return Object.freeze({
    join(reader) {
      const viewer = reader?.membership?.viewer;
      if ((viewer !== 1 && viewer !== 2 && viewer !== 3) || refresh(reader, viewer) === undefined) return;
      // A rejoin must invalidate approvals issued to the previous incarnation.
      advance("joined");
      if (closed) return;
      members.set(viewer, reader);
      return reader.membership;
    },
    propose(membership) {
      if (refresh() === undefined || !isMember(membership) || owner?.membership === membership) return;
      return scope(membership);
    },
    approve(membership, token) {
      const now = refresh();
      if (now === undefined || !isMember(membership) || owner?.membership === membership) return false;
      const expiresAt = verifyRoomApproval(hostApprovalKey, token, scope(membership), now);
      if (expiresAt === undefined) return false;
      owner = { membership, expiresAt };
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
      if (!gatesAllow(nextGates)) close("gate-denied");
      else refresh();
    },
    close: () => close("host-closed"),
    history() {
      refresh();
      return receipts.read();
    },
  });
}
