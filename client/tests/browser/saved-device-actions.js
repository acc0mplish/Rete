import { createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { SavedDeviceActions, savedDeviceReason } from "../../src/components/SavedDeviceActions.tsx";
import { setLang } from "../../src/lib/i18n.ts";
import { dispatchSavedDevice, savedDeviceBlock } from "../../src/lib/saved-device-actions.ts";

const relay = { server: "relay.test", status: { state: "connected" }, fingerprint: "", link: {} };
const device = { server: relay.server, code: "123456", os: "Windows 11" };
const target = { device, relay };
const quality = { fps: 30, bitrateKbps: 2000, maxShort: 1080, adaptive: true, codec: "h264" };
const state = {
  view: "home", confirm: null, selectedServer: relay.server, servers: [relay], savingServers: false,
  devices: [device], sessions: [], decoders: ["h264"],
  draft: { code: "654321", pairing: "112233", busy: false, resolution: { local: true, position: "below" } },
};
const calls = [];
const listeners = new Set();
const tab = {
  ...device, kind: "desktop", id: "watch", state: "live", mode: "viewOnly",
  viewOnlyLocked: false, viewOnlyPending: false,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
let appAvailable = true;
let invalidateOnOpen;
let revision = 0;
const deps = {
  get: () => state,
  supports: (mode) => appAvailable || mode !== "application",
  quality: () => quality,
  atCapacity: () => false,
  readScreen: async () => ({ width: 1600, height: 900 }),
  openSession: async (code, settings, options) => { calls.push({ code, settings, ...options }); },
  openTerminal: async (code, options, check) => {
    if (check()) calls.push({ code, mode: "terminal", ...options });
  },
  focus: (id) => { calls.push({ id }); },
};

function Fixture() {
  const [reason, setReason] = useState();
  return createElement("main", null,
    createElement(SavedDeviceActions, {
      block: (mode) => savedDeviceBlock(deps, target, mode),
      onOpen: async (mode) => {
        const scenario = invalidateOnOpen;
        invalidateOnOpen = undefined;
        if (scenario === "relay") state.selectedServer = "different.test";
        if (scenario === "device") state.devices = [{ ...device, code: "789123" }];
        setReason(await dispatchSavedDevice(deps, target, mode));
      },
    }),
    reason && createElement("p", { role: "status" }, savedDeviceReason(reason)),
  );
}

const root = createRoot(document.querySelector("#root"));
window.savedDeviceFixture = {
  calls, state,
  transition(mode, pending, locked = false) {
    Object.assign(tab, { mode, viewOnlyPending: pending, viewOnlyLocked: locked });
    for (const notify of [...listeners]) notify();
  },
  render(lang, busy = false, app = true, watching = false) {
    state.sessions = watching ? [tab] : [];
    state.selectedServer = relay.server;
    state.devices = [device];
    state.draft.busy = busy;
    appAvailable = app;
    invalidateOnOpen = undefined;
    setLang(lang);
    root.render(createElement(Fixture, { key: ++revision }));
  },
  invalidate(what) {
    invalidateOnOpen = what;
  },
};
root.render(createElement(Fixture));
