import "../../src/styles.css";
import "../../src/glass.css";
import "../../src/home.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { HomeView } from "../../src/components/HomeView";
import { api } from "../../src/lib/api";
import { store } from "../../src/lib/store";

const calls = [];
api.host = { run: async (action) => { calls.push(action); } };

const root = createRoot(document.getElementById("root"));
window.serviceFixture = {
  calls,
  setHost(runtime, serverState = "connected") {
    const server = serverState === "disconnected"
      ? { state: serverState, reason: { kind: "failed" } }
      : { state: serverState };
    flushSync(() => store.setHost({
      available: true,
      runtime,
      server,
      // Keep a stale code outside the running phase to exercise the runtime gate.
      code: serverState === "connected" ? "123456" : null,
      pairing: null,
      pairingLocked: false,
      controllers: [],
      terminals: [],
      viewOnly: null,
      permissions: null,
      windowsToGo: false,
    }));
  },
};
flushSync(() => root.render(createElement(HomeView)));
