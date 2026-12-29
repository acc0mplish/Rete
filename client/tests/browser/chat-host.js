import { StrictMode, createElement } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App";
import { setLang } from "../../src/lib/i18n";
import { loadSessionChatEntry } from "../../src/modules/session-chat-entry";
import "../../src/styles.css";
import "../../src/glass.css";
import "../../src/home.css";

const root = document.getElementById("root");
const role = document.body.dataset.role;
const access = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};

function mount(binding) {
  const app = createRoot(root);
  app.render(createElement(StrictMode, null, createElement(App, { sessionChat: binding })));
  return app;
}

async function mountPeer() {
  const { createSessionChatSurface } = await loadSessionChatEntry();
  const surface = createSessionChatSurface();
  setLang(role === "host" ? "en" : "ko");
  const app = mount(surface.binding);
  let session;
  document.addEventListener("fixture-connect", ({ detail }) => {
    const { source, replacement, approved } = detail;
    const port = structuredClone(source, { transfer: [source] });
    const peer = role === "host" ? "controller" : "host";
    const account = replacement ? "-replacement" : "-account";
    session = surface.replace({
      port, generation: 1, approved, access,
      identity: {
        sessionId: "synthetic", role, localPeerId: role + account, remotePeerId: peer + account,
      },
    });
  });
  document.addEventListener("fixture-approve", () => session.setApproved(true));
  document.addEventListener("fixture-revoke", () => session.setAccess({ ...access, organizationAllows: false }));
  document.addEventListener("fixture-unmount", () => app.unmount());
  root.dataset.ready = "true";
}

function mountBroker() {
  root.className = "fixture-broker";
  const roles = ["host", "controller"];
  const frames = roles.map(role => {
    const frame = document.createElement("iframe");
    frame.title = role;
    frame.src = "/" + role;
    root.append(frame);
    return frame;
  });
  function signal(index, action, detail) {
    frames[index].contentDocument.dispatchEvent(new CustomEvent("fixture-" + action, { detail }));
  }
  function connect(replacement, approved) {
    const { port1, port2 } = new MessageChannel();
    signal(0, "connect", { source: port1, replacement, approved });
    signal(1, "connect", { source: port2, replacement, approved: true });
  }
  for (const [label, action] of [
    ["Connect", () => connect(false, false)],
    ["Approve", () => signal(0, "approve")],
    ["Replace identity", () => connect(true, true)],
    ["Revoke", () => signal(1, "revoke")],
    ["Reconnect", () => connect(true, true)],
    ["Close host", () => signal(0, "unmount")],
    ["Reload host", () => { frames[0].src = "/host"; }],
    ["Navigate host", () => { frames[0].src = "/closed"; }],
  ]) {
    const button = document.createElement("button");
    button.textContent = label;
    button.addEventListener("click", action);
    root.append(button);
  }
}

if (!loadSessionChatEntry) {
  const unused = () => { throw new Error("Disabled App used the injected binding"); };
  mount({ getSnapshot: unused, subscribe: unused, mount: unused });
} else if (role) {
  await mountPeer();
} else {
  mountBroker();
}
