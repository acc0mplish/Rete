import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SessionToolbar } from "../../src/components/SessionToolbar";
import { api } from "../../src/lib/api";
import { localToolPreferences } from "../../src/lib/local-tool-preferences";

const tool = "ui.power-state";
const key = "rete.ui.power-state.v1";
const preferences = localToolPreferences();
const events = ["chargingchange", "levelchange"];
const listeners = new Map(events.map((type) => [type, new Set()]));
let requests = 0;
let additions = 0;
let resolvePending;
let deferred = false;

class Battery extends EventTarget {
  level = 0.67;
  charging = false;

  addEventListener(type, listener, options) {
    super.addEventListener(type, listener, options);
    listeners.get(type).add(listener);
    additions++;
  }

  removeEventListener(type, listener, options) {
    super.removeEventListener(type, listener, options);
    listeners.get(type).delete(listener);
  }
}

const battery = new Battery();
Object.defineProperty(navigator, "getBattery", {
  value() {
    requests++;
    if (deferred) return new Promise((resolve) => { resolvePending = resolve; });
    return Promise.resolve(battery);
  },
});

if (api.kind !== "web" || import.meta.env.VITE_RETE_LOCAL_POWER !== "1") {
  throw new Error("Expected an opt-in browser-local power build");
}

window.powerFixture = {
  inspect() {
    return {
      enabled: preferences.get(tool),
      stored: localStorage.getItem(key),
      requests,
      additions,
      listeners: Object.fromEntries(events.map((type) => [type, listeners.get(type).size])),
      pending: Boolean(resolvePending),
    };
  },
  set(enabled) {
    flushSync(() => {
      if (!preferences.set(tool, enabled)) throw new Error("Power preference write failed");
    });
  },
  defer() {
    deferred = true;
  },
  async resolve() {
    if (!resolvePending) throw new Error("Expected an outstanding battery request");
    resolvePending(battery);
    resolvePending = undefined;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
  },
  changeLevel() {
    battery.level = 0.48;
    battery.dispatchEvent(new Event("levelchange"));
  },
};

const root = createRoot(document.getElementById("root"));
flushSync(() => root.render(
  createElement(SessionToolbar, { fullscreen: false }),
));
