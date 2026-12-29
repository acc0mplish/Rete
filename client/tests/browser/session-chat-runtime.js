import { createElement as h, useLayoutEffect } from "react";
import { mountSessionChatProfile } from "../fixtures/session-chat-profile";

const composers = new Map();
const saved = new Map();

function Compose({ props }) {
  useLayoutEffect(() => {
    composers.set(props.lang, props);
    return () => { composers.delete(props.lang); };
  }, [props]);
  return h("form", { onSubmit(event) { event.preventDefault(); props.onSend(); } },
    h("textarea", {
      "aria-label": props.inputLabel, value: props.value, maxLength: props.maxLength,
      onChange(event) { props.onChange(event.currentTarget.value); },
    }),
    h("button", { type: "submit", disabled: !props.canSend }, props.sendLabel));
}

const runtime = await mountSessionChatProfile(
  document.getElementById("root"), props => h(Compose, { props }),
);
window.sessionChatRuntimeFixture = {
  enabled: runtime !== null,
  ...runtime,
  saveEvents() {
    for (const [lang, props] of composers) saved.set(lang, props);
    if (saved.size !== 2 || [...saved.values()].some(props => !props.canSend)) {
      throw new Error("Missing stale composer callbacks");
    }
  },
  replayEvents() {
    for (const props of saved.values()) {
      props.onChange("Late change");
      props.onSend();
    }
    saved.clear();
  },
};
