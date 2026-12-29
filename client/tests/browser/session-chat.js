import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import SessionChat from "../../src/components/SessionChat";
import { createMemorySessionChatPair, createSessionChat } from "../../src/lib/session-chat";

const access = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};
const [first, second] = createMemorySessionChatPair();
const host = createSessionChat({
  sessionId: "fixture", localPeerId: "host", remotePeerId: "controller", role: "host",
}, access, first);
const controller = createSessionChat({
  sessionId: "fixture", localPeerId: "controller", remotePeerId: "host", role: "controller",
}, access, second);

function controllerCompose(props) {
  return h("form", { onSubmit(event) { event.preventDefault(); props.onSend(); } },
    h("label", null, props.inputLabel, h("textarea", {
      value: props.value, maxLength: props.maxLength,
      onChange: event => props.onChange(event.currentTarget.value),
    })),
    h("button", { type: "submit", disabled: !props.canSend }, props.sendLabel));
}

window.sessionChatFixture = {
  setEnabled(enabled) { host.setAccess({ ...access, enabled }); },
};

createRoot(document.getElementById("root")).render([
  h(SessionChat, { key: "host", chat: host, lang: "en" }),
  h(SessionChat, { key: "controller", chat: controller, lang: "ko", renderCompose: controllerCompose }),
]);
