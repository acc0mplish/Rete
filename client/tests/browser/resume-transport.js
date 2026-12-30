import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SessionOverlay } from "../../src/components/SessionOverlay.tsx";
import { setLang } from "../../src/lib/i18n.ts";
import { loadRecoveryEntry } from "../../src/modules/recovery-entry.ts";
import "../../src/styles.css";

const stage = document.getElementById("root");
const surface = document.createElement("div");
const canvas = document.createElement("div");
const overlay = document.createElement("div");
Object.assign(surface.style, { width: "200px", height: "120px", overflow: "scroll" });
Object.assign(canvas.style, { width: "500px", height: "500px", transformOrigin: "top left" });
surface.append(canvas);
stage.append(surface, overlay);
const root = createRoot(overlay);
const approval = {
  target: "synthetic-device", session: "synthetic-session", approvalGeneration: 1,
  approved: true, enabled: true, visible: true,
};
const saved = { monitor: "secondary", scale: 1.25, scrollX: 32, scrollY: 64 };
let fixture;

function showView(view) {
  surface.hidden = false;
  surface.dataset.monitor = view.monitor;
  canvas.style.transform = `scale(${view.scale})`;
  surface.scrollTo(view.scrollX, view.scrollY);
}

function clearView() {
  delete surface.dataset.monitor;
  canvas.style.transform = "";
  surface.scrollTo(0, 0);
  surface.hidden = true;
}

function readView() {
  return {
    monitor: surface.dataset.monitor, scale: new DOMMatrixReadOnly(getComputedStyle(canvas).transform).a,
    scrollX: surface.scrollLeft, scrollY: surface.scrollTop,
  };
}

function start(attachRecoveryTransport) {
  fixture?.dispose();
  setLang("en");
  const initial = new MessageChannel();
  const stats = { opens: 0, requests: 0, received: 0, verifies: 0, restores: 0, closed: 0 };
  let current = approval;
  let verifierBinding = approval;
  let peer;
  let candidate;
  let mounted = true;
  let disconnectedAt = null;
  const tab = {
    id: "synthetic-tab", retries: 1, state: "active",
    reconnect() { transport.reconnect(); render(); },
  };
  function render() {
    const snapshot = transport.recovery.getSnapshot();
    tab.state = snapshot.phase === "restoring" && stats.opens ? "reconnecting" : "closed";
    flushSync(() => root.render(mounted && snapshot.phase !== "connected"
      ? h(SessionOverlay, { s: tab, recovery: transport.recovery }) : null));
  }
  const transport = attachRecoveryTransport({
    owner: tab,
    current: () => ({ ...current, visible: current.visible && !document.hidden }),
    readView,
    clearView,
    restoreView(view) { stats.restores++; showView(view); },
    openReconnect() {
      stats.opens++;
      const channel = new MessageChannel();
      peer = channel.port2;
      peer.onmessage = ({ data, ports }) => {
        if (data !== "recovery-request" || ports.length) throw new Error("Unexpected control frame");
        stats.requests++;
      };
      candidate = channel.port1;
      const nativeClose = candidate.close.bind(candidate);
      candidate.close = () => {
        nativeClose();
        stats.closed++;
      };
      candidate.addEventListener("message", () => { stats.received++; });
      return candidate;
    },
    verifyReconnect(port) {
      stats.verifies++;
      return port === candidate ? verifierBinding : null;
    },
  }, initial.port1);
  let previous = transport.recovery.getSnapshot().phase;
  const unsubscribe = transport.recovery.subscribe(() => {
    const phase = transport.recovery.getSnapshot().phase;
    if (phase === previous) return;
    previous = phase;
    if (phase === "waiting") disconnectedAt = performance.now();
    render();
  });
  document.addEventListener("visibilitychange", transport.refresh);
  showView(saved);
  render();
  return {
    // Deliver the transport's loss frame directly to start recovery.
    drop: () => initial.port2.postMessage("recovery-disconnect"),
    ready: () => peer.postMessage("recovery-ready"),
    revokeWithReplyQueued() {
      peer.postMessage("recovery-ready");
      current = { ...approval, approved: false };
      transport.refresh();
      current = approval;
      transport.refresh();
    },
    update(patch) { current = { ...approval, ...patch }; transport.refresh(); },
    replaceBinding: () => { verifierBinding = { ...approval, target: "different-target" }; },
    deny: () => { verifierBinding = null; },
    mount(value) { mounted = value; render(); },
    close() { mounted = false; transport.close(); render(); },
    inspect: () => ({
      ...stats, view: surface.hidden ? null : readView(), state: transport.recovery.getSnapshot(),
      elapsed: disconnectedAt === null ? null : performance.now() - disconnectedAt,
    }),
    dispose() {
      unsubscribe();
      document.removeEventListener("visibilitychange", transport.refresh);
      transport.close();
      initial.port2.close();
      peer?.close();
    },
  };
}
addEventListener("fixture-close-tab", () => fixture.close());
addEventListener("pagehide", () => fixture?.dispose());
async function boot() {
  if (!loadRecoveryEntry) throw new Error("Synthetic transport must be explicitly enabled");
  const { attachRecoveryTransport } = await loadRecoveryEntry();
  function reset() { fixture = start(attachRecoveryTransport); }
  reset();
  window.resumeFixture = {
    reset,
    call(method, ...args) { return fixture[method](...args); },
  };
}

boot().catch(error => reportError(error));
