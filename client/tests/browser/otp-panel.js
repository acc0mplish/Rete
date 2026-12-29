import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import OtpPolicyStatus from "../../src/components/OtpPolicyStatus";
import { OtpLockContext } from "../../src/components/otpLockContext";
import { createAppLockController } from "../../src/lib/appLockController";

const calls = [];
window.__TAURI_INTERNALS__ = {
  invoke(command, args) {
    calls.push(JSON.parse(JSON.stringify({ cmd: command, args })));
    return Promise.resolve(null);
  },
};

const inputs = {
  moduleEnabled: true,
  userIdleMs: null,
  orgMaxIdleMs: 10000,
  verifierReady: true,
  recoveryReady: true,
};
const container = document.getElementById("root");
container.tabIndex = -1;
const root = createRoot(container);
let now = 100;
let controller;
let lang = "en";
let policy = "allow";

function tree() {
  return createElement("div", { className: "app" },
    createElement("div", { className: "settings" },
      createElement("div", { className: "settings-body" },
        createElement("div", { className: "settings-page" },
          createElement("div", { className: "group" },
            createElement("div", { className: "rows" },
              createElement(OtpLockContext.Provider, { value: controller },
                createElement(OtpPolicyStatus, { lang, policy }))))))));
}

window.otpPanelFixture = {
  async prepare(nextLang, nextPolicy, open) {
    calls.length = 0;
    now = 100;
    lang = nextLang;
    policy = nextPolicy;
    controller = createAppLockController(
      inputs,
      async () => true,
      async () => {},
      () => now,
    );
    if (open) {
      await controller.unlock();
      if (controller.getSnapshot().phase !== "open") {
        throw new Error("Could not open synthetic lock");
      }
    }
    flushSync(() => root.render(tree()));
    // Reset Chrome's sequential focus start without adding a tab stop.
    container.focus();
    return true;
  },

  lock(mode) {
    const snapshot = controller.getSnapshot();
    if (snapshot.phase !== "open") throw new Error("Expected an open synthetic lock");
    if (mode === "expire") {
      now = snapshot.deadline;
      flushSync(() => controller.tick());
    } else if (mode === "hide") {
      flushSync(() => controller.hide());
    } else {
      throw new Error("Unknown synthetic lock mode");
    }
    return true;
  },

  calls() {
    return calls.slice();
  },
};
