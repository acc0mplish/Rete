import { mediaCalls, setPad } from "./web-capability-io.js";
import { createElement as h, Suspense, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { RoutePreference } from "../../src/components/Route";
import { SessionView } from "../../src/components/SessionView";
import { api } from "../../src/lib/api";
import { gamepads } from "../../src/lib/gamepad";
import { setLang } from "../../src/lib/i18n";
import { presetSettings } from "../../src/lib/presets";
import { RemoteSession } from "../../src/lib/session";
import { store } from "../../src/lib/store";

const wire = new BroadcastChannel("web-capability-wire");
const requests = [];
const errors = [];
const delivered = new Set();
wire.onmessage = ({ data }) => {
  if (data.request) requests.push(data.request);
  if (data.error) errors.push(data.error);
  if (data.delivered) delivered.add(data.delivered);
};
const root = createRoot(document.querySelector("#root"));
let desktop;
let displayed;

function Surface() {
  const app = useSyncExternalStore(store.subscribe, () => store.get().sessions.find(s => s.application));
  const s = displayed === "app" ? app : desktop;
  return h(Suspense, { fallback: null },
    h(RoutePreference), s && h(SessionView, { key: s.id, s }));
}

async function fence() {
  const count = requests.filter(r => r.cmd === "appInfo").length;
  await api.appInfo();
  for (let i = 0; i < 120; i++) {
    if (requests.filter(r => r.cmd === "appInfo").length > count) return;
    await new Promise(requestAnimationFrame);
  }
  throw new Error("Missing wire fence");
}

window.webCapability = {
  async open() {
    const app = await api.appInfo();
    store.configureServers(app);
    store.setWebDecoders(["h264"]);
    desktop = new RemoteSession({ server: app.server, link: api }, "123456789",
      presetSettings("balanced", "h264"));
    desktop.setClipboardSync(false);
    desktop.setAudioEnabled(false);
    await desktop.open();
    desktop.setForeground(true);
    desktop.setInteractive(true);
    flushSync(() => root.render(h(Surface)));
  },
  showApp() {
    displayed = "app";
    flushSync(() => root.render(h(Surface)));
  },
  event(name) {
    delivered.delete(name);
    wire.postMessage(name);
  },
  delivered: name => delivered.has(name),
  pad(pressed) {
    setPad(pressed);
    gamepads.poll();
  },
  async read() {
    await fence();
    return this.peek();
  },
  peek() {
    return {
      requests, errors, mediaCalls,
      desktop: desktop && {
        state: desktop.state, mic: desktop.micState, camera: desktop.cameraState,
        micOn: desktop.micEnabled, cameraOn: desktop.cameraEnabled,
        gamepad: desktop.gamepadState, gamepadSendable: desktop.gamepadSendable,
        notice: desktop.notice?.kind, direct: desktop.stats.direct,
      },
      draftError: store.get().draft.error?.kind,
    };
  },
};

if (api.kind !== "web") throw new Error("Expected the Web backend");
setLang("en");
root.render(h(Surface));
