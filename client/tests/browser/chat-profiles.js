import { createElement } from "react";
import { createRoot } from "react-dom/client";
import SessionChatBoundary from "../../src/components/SessionChatBoundary";
import { loadSessionChatEntry } from "../../src/modules/session-chat-entry";

const access = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};

if (loadSessionChatEntry) {
  const role = location.pathname.slice(1);
  if (role === "host" || role === "controller") {
    const { createLocalSessionChatPortRuntime } = await loadSessionChatEntry();
    const root = createRoot(document.getElementById("root"));
    const lang = role === "host" ? "en" : "ko";
    const peer = role === "host" ? "controller" : "host";
    let chat;
    let port;
    let arrived;
    globalThis.chatProfilePeer = {
      connect(source, generation, options = {}) {
        chat?.close();
        port = structuredClone(source, { transfer: [source] });
        arrived = new Promise(resolve => {
          function observe(event) {
            if (event.data !== "chat-profile-barrier") return;
            port.removeEventListener("message", observe);
            resolve();
          }
          port.addEventListener("message", observe);
        });
        chat = createLocalSessionChatPortRuntime({
          port, generation, approved: options.approved ?? true,
          identity: {
            sessionId: "synthetic-session", localPeerId: options.account ?? role,
            remotePeerId: options.target ?? peer, role,
          },
          access: { ...access, ...options.access },
        });
        root.render(createElement(SessionChatBoundary, { chat, lang, key: generation }));
      },
      barrier() {
        // MessagePort FIFO lets the test observe both initial approval decisions.
        port.postMessage("chat-profile-barrier");
        return arrived;
      },
      setAccess(patch) { chat.setAccess({ ...access, ...patch }); },
      approve(value) { chat.setApproved(value); },
      leaveTarget() { chat.close(); },
      state() { return chat.getSnapshot(); },
      send(text) { return chat.send(text); },
    };
    addEventListener("pagehide", () => chat?.close(), { once: true });
  } else {
    const frames = ["host", "controller"].map(role => {
      const frame = document.createElement("iframe");
      frame.title = role;
      frame.src = "/" + role;
      document.getElementById("root").append(frame);
      return frame;
    });
    const peers = () => frames.map(frame => frame.contentWindow.chatProfilePeer);
    let generation = 0;
    globalThis.chatProfileBroker = {
      ready: () => peers().every(Boolean),
      async connect(options) {
        const { port1, port2 } = new MessageChannel();
        const [host, controller] = peers();
        generation++;
        host.connect(port1, generation, options.host);
        controller.connect(port2, generation, options.controller);
        await Promise.all([host.barrier(), controller.barrier()]);
      },
    };
  }
}
globalThis.chatProfileEnabled = Boolean(loadSessionChatEntry);
