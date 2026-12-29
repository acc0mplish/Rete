import { createElement } from "react";
import { createRoot } from "react-dom/client";
import SessionPower from "../../src/components/SessionPower";
import { createTransportSessionPower } from "../../src/lib/session-power-adapter";
import { samePowerScope } from "../../src/lib/session-power-policy";

const scope = Object.freeze({
  ownerId: "synthetic-owner",
  sessionId: "synthetic-session",
  deviceId: "synthetic-host",
  connectionEpoch: 1,
});
let state = { scope, access: "denied", hostPlatform: "Macos", negotiatedSleepHold: true };
const listeners = new Set();
const authority = {
  read: () => state,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

function publish(access) {
  state = access === null ? null : { ...state, access };
  for (const listener of listeners) listener();
}

const leaseId = "synthetic-lease";
const controller = createTransportSessionPower(authority, {
  async acquire(requestedScope) {
    if (state?.access !== "allowed" || !samePowerScope(scope, requestedScope)) {
      throw new Error("Synthetic consent required");
    }
    await window.acquireTestHold();
    return { leaseId };
  },
  async release(lease) {
    if (lease.leaseId !== leaseId || !samePowerScope(scope, lease.scope)) {
      throw new Error("Unexpected synthetic lease");
    }
    await window.releaseTestHold();
  },
});

window.disconnectSyntheticSession = () => publish(null);
createRoot(document.getElementById("root")).render(createElement("main", null,
  createElement("button", { type: "button", onClick: () => publish("allowed") }, "Allow synthetic session hold"),
  createElement("button", { type: "button", onClick: () => publish("revoked") }, "Revoke synthetic consent"),
  createElement(SessionPower, { controller }),
));
