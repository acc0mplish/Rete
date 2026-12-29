import "../../src/styles.css";
import { createElement as h, useLayoutEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { SessionToolbar } from "../../src/components/SessionToolbar";
import { RemoteSession } from "../../src/lib/session";
import { store } from "../../src/lib/store";

const events = [];
const listeners = new Set();
const screen = document.createElement("div");
const session = Object.assign(Object.create(RemoteSession.prototype), {
  id: "fixture-desktop",
  kind: "desktop",
  mode: "desktop",
  initialMode: "desktop",
  screen,
  state: "live",
  sid: 7,
  hostKey: "fixture",
  hostPlatform: "windows",
  qualityHello: true,
  qualityConnectionId: 1,
  viewOnlyLocked: false,
  interactive: true,
  mainVideo: "active",
  setVisible() {},
  setForeground(value) { this.foreground = value; },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  link: {
    async command(command) {
      if (command.cmd === "input") events.push(...command.events.filter((event) => event.type === "text"));
    },
  },
});
session.input = session.newInput(screen);
const actualSend = session.input.sendText.bind(session.input);
store.add(session);

function Fixture() {
  const host = useRef(null);
  useLayoutEffect(() => { host.current.appendChild(screen); }, []);
  return h("main", null,
    h("div", { className: "session-view", style: { minHeight: 360 } },
      h(SessionToolbar, { fullscreen: false }, h("span", null, "Desktop")),
      h("div", { ref: host })),
    h("div", { className: "session-view" }, h(SessionToolbar, { fullscreen: false }, "Other desktop")),
    h("div", { className: "session-view terminal-view" }, h(SessionToolbar, { fullscreen: false }, "Terminal")),
    h("div", { style: { position: "relative", minHeight: 70, overflow: "hidden", width: "100%" } },
      h(SessionToolbar, { fullscreen: false, application: true }, "Application")),
    h("div", { style: { position: "relative", minHeight: 70, overflow: "hidden", width: "100%" } },
      h(SessionToolbar, { fullscreen: false, popout: true }, "Popout")));
}

window.fixture = {
  drain: () => events.splice(0),
  change(patch) {
    Object.assign(session, patch);
    for (const listener of listeners) listener();
  },
  switchAway: () => store.goHome(),
  switchBack: () => store.setView(session.id),
  failNext() {
    session.input.sendText = () => {
      session.input.sendText = actualSend;
      throw new Error("Synthetic input failure");
    };
  },
  replaceOnQueue() {
    session.input.sendText = (text) => {
      session.input.sendText = actualSend;
      actualSend(text);
      session.qualityConnectionId++;
      for (const listener of listeners) listener();
    };
  },
};
createRoot(document.getElementById("root")).render(h(Fixture));
