import { createElement } from "react";
import { createRoot } from "react-dom/client";
import SessionPower from "../../src/components/SessionPower";
import { createTransportSessionPower } from "../../src/lib/session-power-adapter";
import { samePowerScope } from "../../src/lib/session-power-policy";

const held = new Map();
const grant = Promise.withResolvers();
const retry = Promise.withResolvers();
const releases = [];
const acquisitions = [];

function peer(label) {
  let state = {
    scope: {
      ownerId: `private-owner-${label}`, sessionId: `private-session-${label}`,
      deviceId: "private-host", connectionEpoch: 1,
    },
    access: "allowed",
    hostPlatform: "Windows",
    negotiatedSleepHold: true,
    hostPower: { state: "pluggedIn", percent: 42 },
  };
  const listeners = new Set();
  const authority = {
    read: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    authority,
    update(next) {
      state = { ...state, ...next };
      for (const listener of listeners) listener();
    },
  };
}

const first = peer("first");
const second = peer("second");
const transport = {
  async acquire(scope) {
    const isFirst = samePowerScope(first.authority.read().scope, scope);
    const peer = isFirst ? first : second;
    const current = peer.authority.read();
    if (!samePowerScope(current.scope, scope) || !current.negotiatedSleepHold
      || current.hostPlatform !== "Windows" || current.access !== "allowed") {
      throw new Error("Scope rejected");
    }
    const leaseId = `private-lease-${acquisitions.push(scope)}`;
    held.set(leaseId, scope);
    if (isFirst && acquisitions.length === 2) await grant.promise;
    return { leaseId };
  },
  async release(details) {
    const scope = held.get(details.leaseId);
    if (scope && !samePowerScope(scope, details.scope)) throw new Error("Wrong lease scope");
    held.delete(details.leaseId);
    releases.push(details);
    if (releases.length === 1) throw new Error("Lost reply for private-lease-2");
    if (releases.length === 2) await retry.promise;
  },
};

const firstPower = createTransportSessionPower(first.authority, transport);
const secondPower = createTransportSessionPower(second.authority, transport);
window.sessionPowerAdapterFixture = {
  omitCapability: () => first.update({ negotiatedSleepHold: undefined }),
  unsupported: () => first.update({ negotiatedSleepHold: true, hostPlatform: "Linux" }),
  restore: () => first.update({ hostPlatform: "Windows" }),
  replaceScope: () => first.update({
    scope: { ...first.authority.read().scope, connectionEpoch: 2 },
  }),
  finishGrant: () => grant.resolve(),
  finishRetry: () => retry.resolve(),
  evidence: () => ({
    acquisitions: acquisitions.length,
    releases: releases.length,
    sameOriginalReceipt: releases.length >= 2 && releases[0] === releases[1]
      && samePowerScope(releases[1].scope, acquisitions[1]),
    firstHeld: [...held.values()].some(scope => scope.ownerId === first.authority.read().scope.ownerId),
    secondHeld: [...held.values()].some(scope => scope.ownerId === second.authority.read().scope.ownerId),
  }),
};

createRoot(document.getElementById("root")).render(createElement("main", null,
  createElement("div", { id: "first" }, createElement(SessionPower, { controller: firstPower })),
  createElement("div", { id: "second" }, createElement(SessionPower, { controller: secondPower })),
  createElement("div", { id: "absent" }, createElement(SessionPower)),
));
