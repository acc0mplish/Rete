import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "../../src/components/management/klic.css";
import { loadSessionChatEntry } from "../../src/modules/session-chat-entry";

const access = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};

if (loadSessionChatEntry) {
  const role = location.pathname.slice(1);
  if (role === "host" || role === "controller") {
    const { default: Entry, createLocalSessionChatPortRuntime } = await loadSessionChatEntry();
    const lang = role === "host" ? "en" : "ko";
    document.documentElement.lang = lang;
    const root = createRoot(document.getElementById("root"));
    const peer = role === "host" ? "controller" : "host";
    const identity = {
      sessionId: "synthetic", localPeerId: role + "-account", remotePeerId: peer + "-account", role,
    };
    let chat;
    globalThis.chatChannelFixture = {
      connect(source, generation, approved) {
        chat?.close();
        const port = structuredClone(source, { transfer: [source] });
        chat = createLocalSessionChatPortRuntime({ port, identity, access, generation, approved });
        root.render(createElement(Entry, { chat, lang, key: generation }));
      },
      approve(value) { chat.setApproved(value); },
      setAccess(patch) { chat.setAccess({ ...access, ...patch }); },
      close() { chat.close(); },
      state() { return chat.getSnapshot(); },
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
    let generation = 0;
    globalThis.chatChannelBroker = {
      ready() { return frames.every(frame => frame.contentWindow.chatChannelFixture); },
      connect(hostApproved, controllerApproved) {
        const { port1, port2 } = new MessageChannel();
        generation++;
        // Direct trusted handoff into each frame's realm. Only the ports carry chat traffic.
        frames[0].contentWindow.chatChannelFixture.connect(port1, generation, hostApproved);
        frames[1].contentWindow.chatChannelFixture.connect(port2, generation, controllerApproved);
      },
    };
  }
}
globalThis.chatChannelBuildEnabled = Boolean(loadSessionChatEntry);
