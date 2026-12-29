import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TerminalView } from "../../src/components/TerminalView";
import { SessionToolbar } from "../../src/components/SessionToolbar";
import { setLang } from "../../src/lib/i18n";
import { localToolPreferences } from "../../src/lib/local-tool-preferences";
import { bindSessionPower } from "../../src/lib/session-power-binding";
import { createSessionPowerOwner } from "../../src/lib/session-power-owner";
import { samePowerScope } from "../../src/lib/session-power-policy";
import styles from "../../src/styles.css?inline";

const style = document.createElement("style");
style.textContent = styles;
document.head.append(style);

const mount = document.getElementById("root");
const root = createRoot(mount);
const owner = createSessionPowerOwner();
const battery = Object.assign(new EventTarget(), { level: 0.67, charging: false });
Object.defineProperty(navigator, "getBattery", { configurable: true, value: async () => battery });
localToolPreferences().set("ui.power-state", true);

const live = new Map();
let requests = 0;
let releases = 0;
let peer;
let visible = true;
let toolbarKey = 0;
let mode;
let terminalOwner;

function connect(epoch, percent) {
  const updates = new Set();
  let version = 0;
  const session = {
    id: "synthetic-session", kind: "terminal", state: "live", termState: "open",
    code: "123456", fontSize: 14, number: null,
    attach() {}, detach() {}, focus() {},
    getVersion: () => version,
    subscribe(listener) {
      updates.add(listener);
      return () => updates.delete(listener);
    },
    disconnect() {
      session.state = "closed";
      version++;
      for (const notify of [...updates]) notify();
    },
  };
  const scope = { ownerId: "synthetic-owner", sessionId: session.id, deviceId: "synthetic-host", connectionEpoch: epoch };
  let state = { scope, access: "denied", hostPlatform: "Macos", negotiatedSleepHold: true,
    hostPower: { percent, state: "battery" } };
  const listeners = new Set();
  const binding = bindSessionPower(session, scope, {
    read: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  }, {
    async acquire(requested) {
      if (state.access !== "allowed" || !samePowerScope(requested, scope)) throw new Error("Synthetic consent required");
      const leaseId = String(++requests);
      await window.acquireTestHold();
      live.set(leaseId, scope);
      return { leaseId };
    },
    async release({ leaseId, scope: releasedScope }) {
      if (!live.has(leaseId) || !samePowerScope(live.get(leaseId), releasedScope)) {
        throw new Error("Unexpected synthetic release");
      }
      await window.releaseTestHold();
      live.delete(leaseId);
      releases++;
    },
  });
  peer = {
    session, binding, listeners, updates,
    publish(access) {
      state = { ...state, access };
      for (const listener of listeners) listener();
    },
  };
  if (mode) {
    peer.publish("allowed");
    if (mode === "owner") {
      terminalOwner = createSessionPowerOwner();
      void terminalOwner.replace(binding);
    }
    render();
    return;
  }
  const cleanup = owner.replace(binding);
  owner.watch(session);
  render();
  return cleanup;
}

function render() {
  if (mode) {
    root.render(createElement(StrictMode, null, visible && createElement(TerminalView, {
      s: peer.session,
      powerOwner: mode === "owner" ? terminalOwner : undefined,
      powerBinding: mode === "direct" ? peer.binding : undefined,
    })));
    return;
  }
  root.render(createElement(StrictMode, null, visible && createElement(SessionToolbar, {
    key: toolbarKey, fullscreen: false,
    sessionPower: peer && { session: peer.session, owner },
  }, createElement("span", null, "Synthetic terminal"))));
}

const actions = {
  connect: () => connect(1, 42),
  replace: () => connect(2, 83),
  allow: () => peer.publish("allowed"),
  revoke: () => peer.publish("revoked"),
  hide: () => { visible = false; render(); },
  show: () => { visible = true; toolbarKey++; render(); },
  korean: () => setLang("ko"),
  end: () => peer.session.disconnect(),
  terminal: () => { mode = "owner"; connect(3, 60); },
  direct: () => { mode = "direct"; connect(requests + 4, 60); },
  remove: () => { mode = "removed"; render(); },
  hold: () => peer.binding.controllerFor(peer.session).request(),
};
mount.addEventListener("fixture-action", event => {
  Promise.resolve().then(actions[event.detail]).then(released => {
    if (released === false) throw new Error("Synthetic release did not settle");
  }).catch(error => { mount.dataset.error = String(error); });
});
mount.addEventListener("fixture-evidence", () => {
  mount.dataset.subscriptions = String(peer?.listeners.size ?? 0);
  mount.dataset.watchers = String(peer?.updates.size ?? 0);
  mount.dataset.evidence = JSON.stringify({ requests, releases, held: live.size });
});
render();
