import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SessionToolbar } from "../../src/components/SessionToolbar";
import { setLang } from "../../src/lib/i18n";
import { localToolPreferences } from "../../src/lib/local-tool-preferences";
import { bindSessionPower } from "../../src/lib/session-power-binding";
import { samePowerScope } from "../../src/lib/session-power-policy";
import styles from "../../src/styles.css?inline";

const style = document.createElement("style");
style.textContent = styles;
document.head.append(style);

const mount = document.getElementById("root");
mount.addEventListener("fixture-check-asset", () => {
  const preview = document.createElement("div");
  preview.hidden = true;
  document.body.append(preview);
  preview.className = "theme-preview system";
  const systemBackground = getComputedStyle(preview).backgroundImage;
  preview.className = "theme-preview dark";
  const darkBackground = getComputedStyle(preview).getPropertyValue("--p-bg");
  preview.remove();
  if (![systemBackground, darkBackground].every(value => /url\(["']?data:image\/webp;base64,/.test(value))) {
    mount.dataset.error = "Expected Vite to inline the theme preview WebP";
  }
});
const root = createRoot(mount);
const localTools = localToolPreferences();
const requests = [];
const live = new Map();
const releases = [];
const late = Promise.withResolvers();
const battery = Object.assign(new EventTarget(), { level: 0.67, charging: false });

function peer(name, percent, access) {
  const session = { id: "same-local-id" };
  const scope = { ownerId: name, sessionId: name, deviceId: "synthetic-host", connectionEpoch: 1 };
  let state = {
    scope, access, hostPlatform: "Windows", negotiatedSleepHold: true,
    hostPower: { percent, state: "pluggedIn" },
  };
  const listeners = new Set();
  const authority = {
    read: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const transport = {
    async acquire(requested) {
      if (!samePowerScope(state.scope, requested) || state.access !== "allowed") throw new Error("Denied");
      const leaseId = String(requests.push({ name, requested }));
      live.set(leaseId, requested);
      if (leaseId === "1") await late.promise;
      return { leaseId };
    },
    async release({ leaseId, scope }) {
      if (!live.has(leaseId) || !samePowerScope(live.get(leaseId), scope)) throw new Error("Unexpected release");
      live.delete(leaseId);
      releases.push(name);
    },
  };
  return {
    session,
    binding: bindSessionPower(session, scope, authority, transport),
    access(access) {
      state = { ...state, access };
      listeners.forEach(listener => listener());
    },
  };
}
const first = peer("first", 42, "denied");
const second = peer("second", 83, "allowed");
Object.defineProperty(navigator, "getBattery", { configurable: true, value: undefined });
let owner = first;
let popout = false;
let title = "Fixture";
function render() {
  root.render(createElement(StrictMode, null,
    createElement(SessionToolbar, { fullscreen: false, popout, powerOwner: owner },
      createElement("span", null, title))));
}
const actions = {
  enable: () => localTools.set("ui.power-state", true),
  disable: () => localTools.set("ui.power-state", false),
  allow: () => first.access("allowed"),
  withdraw: () => first.access("revoked"),
  grant: () => late.resolve(),
  rerender: () => { title = "Renamed"; render(); },
  wrong: () => { owner = { ...first, session: { ...first.session } }; render(); },
  second: () => { owner = second; render(); },
  popout: () => { popout = true; render(); },
  absent: () => { popout = false; owner = { session: second.session }; render(); },
  battery: () => {
    Object.defineProperty(navigator, "getBattery", { value: async () => battery });
    owner = second;
    setLang("ko");
    localTools.set("ui.power-state", true);
    render();
  },
  end: () => second.binding.end(),
};
mount.addEventListener("fixture-action", event => {
  const action = actions[event.detail];
  if (!action) throw new Error("Unknown fixture action");
  Promise.resolve(action()).catch(error => { mount.dataset.error = String(error); });
});
mount.addEventListener("fixture-evidence", () => {
  mount.dataset.evidence = JSON.stringify({
    requests: requests.map(({ name }) => name), releases, held: live.size,
  });
});
render();
