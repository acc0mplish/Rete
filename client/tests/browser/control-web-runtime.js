import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { SessionOverlay } from "../../src/components/SessionOverlay";
import { api } from "../../src/lib/api";
import { setLang } from "../../src/lib/i18n";
import { connectionReadiness } from "../../src/lib/relay-diagnostics";
import { TerminalSession } from "../../src/lib/terminal";

const wire = new BroadcastChannel("control-web-runtime");
const frames = [];
const readers = [];
wire.onmessage = ({ data }) => {
  if (data.type !== "outbound") return;
  const read = readers.shift();
  if (read) read(data.frame);
  else frames.push(data.frame);
};

const root = createRoot(document.querySelector("main"));
let session;
let unsubscribe;

window.fixture = {
  async start(lang) {
    if (api.kind !== "web" || session) throw new Error("Expected a fresh web backend");
    await new Promise((resolve) => {
      const unsubscribeStatus = api.onServerStatus((status) => {
        if (status.state === "connected") {
          unsubscribeStatus();
          resolve();
        }
      });
      void api.serverStatus().then((status) => {
        if (status.state === "connected") {
          unsubscribeStatus();
          resolve();
        }
      });
    });
    setLang(lang);
    session = new TerminalSession({ server: "", link: api }, "123456");
    unsubscribe = session.subscribe(() => {
      flushSync(() => root.render(createElement(SessionOverlay, { s: session })));
    });
    session.reconnect();
  },
  nextFrame() {
    if (frames.length) return frames.shift();
    return new Promise((resolve) => readers.push(resolve));
  },
  reply(id, err) {
    wire.postMessage({ type: "inbound", frame: JSON.stringify({ type: "reply", id, err }) });
  },
  snapshot() {
    return {
      state: session.state,
      sid: session.sid,
      retries: session.retries,
      reason: session.closedReason,
      classification: connectionReadiness({ direct: session.closedReason?.kind }).direct,
    };
  },
  dispose() {
    unsubscribe();
    session.dispose();
    api.dispose();
    root.unmount();
    wire.close();
    return frames;
  },
};
