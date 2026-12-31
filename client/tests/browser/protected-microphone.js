import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { setLang } from "../../src/lib/i18n";
import { RemoteSession } from "../../src/lib/session";

const root = createRoot(document.getElementById("root"));
let session;
let adapter;
let commands;
let effects;
let mount = 0;

class FakeMicrophone {
  async start() { effects.push("start"); }
  stop() { effects.push("stop"); }
}

Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
  value() {
    effects.push("unexpected media access");
    throw new Error("Unexpected real media access");
  },
});

function makeSession() {
  const s = Object.assign(Object.create(RemoteSession.prototype), {
    sid: 7, state: "live", mode: "desktop", hostPlatform: "windows",
    code: "123456789", hostName: "Synthetic host", kind: "desktop",
    foreground: true, disposed: false, annotating: false,
    mic: null, micEntry: null, micState: null, micError: null,
    micEnabled: false, micOn: false, micCapturing: false,
    privacyState: null, privacyDetail: null, privacyWanted: false,
    privacyWarning: false, inputProtectionWarning: false,
    stats: { direct: null, fps: 0, kbps: 0, width: 0 },
    cameraState: null, screenState: null, gamepadState: null,
    scaleMode: "fit", zoom: 1, displays: [], shown: [],
    input: { mode: "auto", focus() {} },
    screen: document.createElement("div"),
    listeners: new Set(), popouts: new Map(), version: 0,
    attach(host) { host.append(this.screen); },
    detach() { this.screen.remove(); },
    setInteractive() {},
    link: { async command(command) { commands.push(command); } },
  });
  s.subscribe = (listener) => {
    s.listeners.add(listener);
    return () => s.listeners.delete(listener);
  };
  s.getVersion = () => s.version;
  return s;
}

window.protectedMicrophone = {
  loadMic() { return adapter.promise; },
  async setup(lang, delayed) {
    const { SessionView } = await import("../../src/components/SessionView");
    setLang(lang);
    document.documentElement.lang = lang;
    adapter = Promise.withResolvers();
    commands = [];
    effects = [];
    session = makeSession();
    if (!delayed) adapter.resolve({ MicCapture: FakeMicrophone });
    session.onEvent({ type: "mic", state: "ready", detail: null });
    session.onEvent({ type: "peripheral", module: "media.mic", approval: "approved", occupancy: "free", revoked: false });
    flushSync(() => root.render(createElement(SessionView, { s: session, key: ++mount })));
  },
  report(event) {
    flushSync(() => session.onEvent(event));
  },
  enable(value) {
    flushSync(() => session.setMicEnabled(value));
  },
  async resolveAdapter() {
    adapter.resolve({ MicCapture: FakeMicrophone });
    await session.micEntry;
  },
  read() {
    return { enabled: session.micEnabled, commands, effects };
  },
};
