import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import SessionChat from "../../src/components/SessionChat";
import { setLang } from "../../src/lib/i18n";
import { localToolPreferences } from "../../src/lib/local-tool-preferences";
import { createMemorySessionChatPair, createSessionChat } from "../../src/lib/session-chat";
import { SNIPPETS_KEY } from "../../src/lib/snippet-storage";

const access = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};
const root = createRoot(document.getElementById("root"));

function makePair() {
  const [first, second] = createMemorySessionChatPair();
  return [
    createSessionChat({
      sessionId: "fixture", localPeerId: "host", remotePeerId: "controller", role: "host",
    }, access, first),
    createSessionChat({
      sessionId: "fixture", localPeerId: "controller", remotePeerId: "host", role: "controller",
    }, access, second),
  ];
}

let [host, controller] = makePair();
function render() {
  root.render([
    h(SessionChat, { key: "host", chat: host, lang: "en" }),
    h(SessionChat, { key: "controller", chat: controller, lang: "ko" }),
  ]);
}

setLang("en");
window.sessionChatSnippets = {
  consent(enabled) {
    if (!localToolPreferences().set("ui.snippets", enabled)) throw new Error("Consent write failed");
  },
  seed() {
    localStorage.setItem(SNIPPETS_KEY, JSON.stringify([
      { id: "a".repeat(32), text: "Hello from a local snippet" },
      { id: "b".repeat(32), text: "password=synthetic-fixture-secret" },
      { id: "c".repeat(32), text: "S".repeat(100) },
    ]));
  },
  audit() { return [host.getAuditCounts(), controller.getAuditCounts()]; },
  setPolicy(allowed) { host.setAccess({ ...access, organizationAllows: allowed }); },
  replacePair() {
    // Keep the old pair available so replacement is independent of revocation.
    [host, controller] = makePair();
    render();
  },
};
render();
