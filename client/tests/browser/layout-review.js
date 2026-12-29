import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { VirtualDisplayPanel } from "../../src/components/VirtualDisplayPanel";

const root = createRoot(document.getElementById("root"));
const calls = [];
let session;
let instance = 0;

function report(width = 1920) {
  const settings = { width, height: 1080, scale: 100, follow: false };
  return {
    state: "ready",
    monitors: [{ position: "right", settings }],
    actual: [{ ...settings, state: "ready", settings }],
  };
}

function reset(conflict) {
  calls.length = 0;
  session = {
    sid: 7,
    state: "live",
    mode: "desktop",
    hostPlatform: "windows",
    foreground: true,
    disposed: false,
    viewOnly: false,
    layoutEditable: true,
    virtualDisplay: null,
    virtualLayoutConflict: conflict,
    virtualLayout: report(),
    canFitViewer: false,
    viewerFitState: "idle",
    configureVirtualLayout(monitors) {
      calls.push({ sid: this.sid, monitors: structuredClone(monitors) });
    },
  };
  flushSync(() => root.render(createElement(VirtualDisplayPanel, {
    s: session, key: ++instance,
  })));
}

window.layoutFixture = {
  calls,
  reset,
  replaceReport() {
    // A report can replace the session field before React refreshes the panel.
    const width = session.virtualLayout.actual[0].width;
    session.virtualLayout = report(width === 1920 ? 2560 : 1920);
  },
};

reset(true);
