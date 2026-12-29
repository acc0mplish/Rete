import { openSyntheticRoomControl } from "./room-control.mjs";
import { ROOM_GUEST_FIXTURE_SOURCE } from "./room-guest.mjs";

const isHandle = value => value !== null && typeof value === "object";

export function openSyntheticGuestControl({ source, trustedBinding, ...options } = {}) {
  if (source !== ROOM_GUEST_FIXTURE_SOURCE || typeof trustedBinding !== "function") return;

  const bindings = new Map();
  const receipts = [];
  const control = openSyntheticRoomControl({
    ...options,
    trustedReader(viewer) {
      const bound = bindings.get(viewer);
      if (bound && trustedBinding(viewer) === bound && bound.reader.snapshot().cause === null) {
        return bound.reader;
      }
      bindings.delete(viewer);
    },
  });
  if (!control) return;

  function exactMembership(membership) {
    const bound = bindings.get(membership?.viewer);
    return bound?.reader.membership === membership ? bound : undefined;
  }

  function decide(tab, membership, authority, kind) {
    const bound = exactMembership(membership);
    if (!bound || tab !== bound.tab || authority !== bound.authority) return "binding-stale";
    if (kind === "device" || kind === "file" || kind === "shell") return "outside-web-grade";
    if (kind !== "basic-indicator") return "unknown-action";
    if (control.canControl(membership)) return "approved";
    if (bindings.get(membership.viewer) !== bound) return "binding-stale";
    return "approval-required";
  }

  function decision(tab, membership, authority, kind) {
    const reason = decide(tab, membership, authority, kind);
    const action = kind === "basic-indicator" || kind === "device" || kind === "file" || kind === "shell"
      ? kind : "unknown";
    return Object.freeze({ action, decision: reason === "approved" ? "allow" : "deny", reason });
  }

  return Object.freeze({
    check: (tab, membership, authority) => decision(tab, membership, authority, "basic-indicator"),
    // Host-only adapter. Joining or switching authority requires a new viewer reader.
    join(binding) {
      const reader = binding?.reader;
      const membership = reader?.membership;
      const viewer = membership?.viewer;
      if ((viewer !== 1 && viewer !== 2 && viewer !== 3) || !Object.isFrozen(binding) ||
          !isHandle(binding.tab) || !isHandle(binding.authority) ||
          trustedBinding(viewer) !== binding) return;
      const previous = bindings.get(viewer);
      if (previous?.reader === reader) return;
      if (previous) control.remove(previous.reader.membership, "departed");
      bindings.set(viewer, binding);
      const joined = control.join(reader);
      if (!joined) bindings.delete(viewer);
      return joined;
    },
    propose: control.propose,
    approve: control.approve,
    remove(membership, reason) {
      const bound = exactMembership(membership);
      const removed = control.remove(membership, reason);
      if (removed && bindings.get(membership.viewer) === bound) bindings.delete(membership.viewer);
      return removed;
    },
    updateGates: control.updateGates,
    close() {
      control.close();
      bindings.clear();
    },
    request(tab, membership, authority, kind) {
      const receipt = decision(tab, membership, authority, kind);
      if (receipts.length === 32) receipts.shift();
      receipts.push(receipt);
      return receipt;
    },
    receipts: () => Object.freeze(receipts.slice()),
  });
}
