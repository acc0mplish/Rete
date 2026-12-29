import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SessionOverlay } from "../../src/components/SessionOverlay.tsx";
import { setLang } from "../../src/lib/i18n.ts";
import { RecoverySession } from "../../src/lib/recovery-session.ts";
import { RECOVERY_LIMIT_MS } from "../../src/lib/recovery-window.ts";
import "../../src/styles.css";

const root = createRoot(document.getElementById("root"));
const approval = {
  target: "synthetic-device", session: "synthetic-connection", approvalGeneration: 1,
  visible: true, enabled: true, approved: true,
};
const view = { monitor: "secondary", scale: 1.25, scrollX: 32, scrollY: 64 };
let now, session, recovery, shownRecovery, attempt, calls, epoch = 0;

function render() {
  flushSync(() => root.render(h(SessionOverlay, {
    key: epoch + ":" + session.state, s: session, recovery: shownRecovery,
  })));
}

addEventListener("fixture-close-tab", ({ detail }) => {
  if (detail !== session.id) throw new Error("Unexpected tab");
  calls.close++;
  flushSync(() => root.render(null));
});

window.fixture = {
  reset(lang, options = {}) {
    setLang(lang);
    epoch++;
    now = 0;
    attempt = null;
    calls = { reconnect: 0, pairing: [], close: 0 };
    session = {
      id: "fixture-tab", state: options.state ?? "closed", retries: 1,
      closedReason: options.pairing ? { kind: "pairingRequired" } : null,
      reconnect() {
        calls.reconnect++;
        attempt = recovery.pendingAttempt;
        session.state = "reconnecting";
        render();
      },
      pairWith(code) { calls.pairing.push(code); },
    };
    recovery = new RecoverySession(options.wrongOwner ? {} : session, {
      ...approval, approved: options.approved ?? true,
    }, () => now);
    recovery.disconnect(view);
    shownRecovery = options.legacy ? undefined : recovery;
    now = 1200;
    recovery.refresh();
    render();
  },
  calls: () => calls,
  update: patch => flushSync(() => recovery.update({ ...approval, ...patch })),
  time(offset) { now = RECOVERY_LIMIT_MS + offset; },
  result(patch = {}) {
    if (!attempt) throw new Error("Transport has no consent token");
    return recovery.complete(attempt, { ...approval, ...patch });
  },
  hasConsent: () => recovery.pendingAttempt !== null,
};
