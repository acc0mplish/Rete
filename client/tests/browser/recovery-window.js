import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import RecoveryStatus from "../../src/components/RecoveryStatus.tsx";
import { RecoveryWindow, RECOVERY_LIMIT_MS } from "../../src/lib/recovery-window.ts";
import "../../src/components/management/klic.css";

const root = createRoot(document.getElementById("root"));
const context = {
  target: "synthetic-target", session: "synthetic-session", approvalGeneration: 1,
  enabled: true, visible: true, approved: true,
};
const view = { monitor: "synthetic-secondary", scale: 1.25, scrollX: 32, scrollY: 64 };

let lang;
let recovery;
let current;
let now;
let transport;
let attempt;
let restores;
let applied;

function render() {
  const state = recovery.observe(current);
  flushSync(() => root.render(createElement(RecoveryStatus, {
    state, lang,
    onRestore() {
      attempt = recovery.begin(current);
      render();
    },
  })));
}

window.fixture = {
  reset(language, patch = {}) {
    lang = language;
    document.documentElement.lang = lang;
    now = 0;
    current = { ...context, ...patch };
    recovery = new RecoveryWindow(() => now);
    transport = recovery.arm(current);
    attempt = null;
    applied = null;
    restores = 0;
    if (transport) recovery.disconnect(transport, current, view);
    now = 1200;
    render();
  },

  programmaticClick() {
    document.querySelector(".recovery-status button").click();
    return attempt === null;
  },

  expire() {
    now = RECOVERY_LIMIT_MS;
    render();
  },

  change(patch) {
    current = { ...context, ...patch };
    render();
  },

  result() {
    if (!attempt) throw new Error("No explicit recovery action");
    const result = recovery.complete(attempt, context, current);
    if (result) {
      restores++;
      applied = result.view;
      // Deliver a duplicate disconnect from the old transport as well.
      recovery.disconnect(transport, current, view);
    }
    render();
    return { restores, applied };
  },
};
