import "../../src/styles.css";
import { createElement, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { VirtualDisplayPanel } from "../../src/components/VirtualDisplayPanel";
import { setLang } from "../../src/lib/i18n";
import { RemoteSession } from "../../src/lib/session";

const root = createRoot(document.getElementById("root"));
const commands = [];
const saved = [];
let session;

function makeSession(sid) {
  const settings = { width: 1920, height: 1080, scale: 100, follow: false };
  // Use the real event and notification methods without constructing input or media surfaces.
  const s = Object.assign(Object.create(RemoteSession.prototype), {
    sid, state: "live", mode: "desktop", hostPlatform: "windows",
    privacyState: null, privacyDetail: null, privacyWanted: false, annotating: false,
    virtualDisplay: null, virtualLayoutConflict: true,
    virtualLayout: {
      state: "ready",
      monitors: [{ position: "right", settings }],
      actual: [{ ...settings, state: "ready", settings }],
    },
    listeners: new Set(), popouts: new Map(), version: 0,
    link: { async command(command) { commands.push(command); } },
    onDisplaySettingsChange(settings) { saved.push(settings); },
  });
  // Class-field subscriptions are initialized by the constructor in a real session.
  s.subscribe = (listener) => {
    s.listeners.add(listener);
    return () => s.listeners.delete(listener);
  };
  s.getVersion = () => s.version;
  return s;
}

function Panel({ s }) {
  useSyncExternalStore(s.subscribe, s.getVersion);
  return createElement(VirtualDisplayPanel, { s });
}

function mount(sid) {
  session = makeSession(sid);
  flushSync(() => root.render(createElement(Panel, { s: session, key: sid })));
}

window.recoveryFixture = {
  setup(lang) {
    setLang(lang);
    document.documentElement.lang = lang;
    mount(7);
  },
  report([state, detail]) {
    flushSync(() => session.onEvent({ type: "privacy", state, detail }));
  },
  replaceSession() {
    mount(session.sid + 1);
  },
  effects() {
    return { commands, saved };
  },
};
