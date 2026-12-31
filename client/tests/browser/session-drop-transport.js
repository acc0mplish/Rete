// Browser fixture for the session file-drop transport path. It mounts the real
// App, RemoteSession and ConsoleLink.prototype.offerFiles with a synthetic link
// (one in-memory RPC, no WebSocket) and test-controlled host decisions.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App";
import { ConsoleLink } from "../../src/lib/console.ts";
import { presetSettings } from "../../src/lib/presets.ts";
import { RemoteSession } from "../../src/lib/session.ts";
import {
  bindConnectedProviders,
  installSessionProviderRegistration,
} from "../../src/lib/session-provider-entry.ts";
import { createSessionProviderRegistry } from "../../src/lib/session-provider-registry.ts";
import { store } from "../../src/lib/store.ts";
import "../../src/styles.css";
import "../../src/glass.css";
import "../../src/home.css";

const noop = () => {};
const channel = { sid: 1 };
let stagedPath;

function generatedSession(epoch) {
  const media = {
    setLayout: noop,
    setNativeVideo: noop,
    requestKeyframe: noop,
    requestFrameSize: noop,
    setAudio: noop,
    setSync: noop,
    setScreenOutput: noop,
    dispose: noop,
  };
  const link = {
    kind: "web",
    transportEpoch: 1,
    connected: true,
    disposed: false,
    chans: new Map([[1, channel]]),
    local: [],
    view: () => media,
    command: async () => {},
    offerFiles: ConsoleLink.prototype.offerFiles,
    async call(cmd, args) {
      if (cmd !== "offerFiles") throw new Error(`Unexpected synthetic RPC: ${cmd}`);
      window.calls++;
      if (window.fail) {
        window.fail = false;
        throw new Error("interrupted");
      }
      window.ack = args.offerId;
      if (!Array.isArray(args.items) || args.items.length !== 1 ||
          !Array.isArray(args.items[0]?.path) || args.items[0].path.length !== 1 ||
          args.items[0].path[0] !== "file-1") {
        throw new Error("Expected one offered path: file-1");
      }
      stagedPath = args.items[0].path;
    },
  };
  link.sessionProviders = ConsoleLink.prototype.sessionProviders.bind(link);
  const session = new RemoteSession(
    { server: "synthetic", link },
    "123456",
    presetSettings("balanced", "riv"),
  );
  Object.assign(session, {
    id: "synthetic-session",
    state: "live",
    sid: 1,
    audioEnabled: false,
    qualityHello: true,
    qualityConnectionId: epoch,
    viewOnlyLocked: false,
    stats: { ...session.stats, direct: true },
  });
  return session;
}

const session = generatedSession(7);
store.add(session);

const registry = createSessionProviderRegistry(store);
installSessionProviderRegistration(registry.register);

session.clipboardSync = true;
bindConnectedProviders(session, session.link);

window.allow = (flag) => {
  const allowed = flag === true;
  session.onEvent({
    type: "fileTransfer",
    filesManager: allowed,
    clipboardFiles: allowed,
  });
};

window.drop = () => {
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File(["rete"], "sample.txt"));
  const target = document.querySelector('[data-testid="browser-drop-target"]');
  if (!target) throw new Error("Browser drop target is not mounted");
  target.dispatchEvent(new DragEvent("drop", {
    bubbles: true,
    cancelable: true,
    dataTransfer,
  }));
};

window.read = async () => {
  const entry = session.link.local.find((candidate) => candidate.offerId === window.ack);
  if (!entry) throw new Error("No offered file matches the current acknowledgement");
  const data = await entry.files.read(stagedPath, 0, 4, 1, entry.current);
  return [...data];
};

window.rotate = () => {
  session.link.transportEpoch++;
  session.emit();
};

window.calls = 0;
window.reads = 0;
window.fail = false;

const nativeArrayBuffer = Blob.prototype.arrayBuffer;
Blob.prototype.arrayBuffer = function () {
  window.reads++;
  return nativeArrayBuffer.call(this);
};

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Missing #root for the session drop fixture");
const root = createRoot(rootElement);
flushSync(() => {
  root.render(createElement(App, {
    browserFileDrop: registry.fileDrop,
    sessionServices: registry.services,
  }));
});
