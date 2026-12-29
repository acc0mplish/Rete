import { createElement as h, useReducer, useRef } from "react";
import { createRoot } from "react-dom/client";
import { loadSerialPreview } from "../../src/modules/usb-serial-entry.ts";

const locale = navigator.language.startsWith("ko") ? "ko" : "en";
const labels = locale === "ko"
  ? ["활성 세션", "합성 표본 보내기", "이전 표본 보내기", "정책 전환", "세션 교체"]
  : ["Active session", "Send synthetic sample", "Send stale sample", "Toggle policy", "Replace session"];
const gates = {
  featureEnabled: true, runtimeEnabled: true, policyAllows: true, freeTier: true,
  controllerSupported: true, hostSupported: true, auditAvailable: true,
};

if (!loadSerialPreview) throw new Error("Synthetic serial preview flag is required");
void loadSerialPreview().then(({ default: Panel, createSerialPreview, updateSerialPreview }) => {
  function Fixture() {
    const [state, dispatch] = useReducer(updateSerialPreview, gates, initial => createSerialPreview("1", initial));
    const previousGeneration = useRef();
    const generation = state.attachment?.generation;
    const button = (text, onClick) => h("button", { type: "button", onClick }, text);
    const sample = (target, milliunits) => {
      if (target) dispatch({ type: "sample", generation: target, measurement: { milliunits, unit: "volt" } });
    };

    return h("main", { lang: locale },
      h("p", null, `${labels[0]} ${state.session}`),
      h(Panel, { state, dispatch, locale }),
      button(labels[1], () => {
        previousGeneration.current = generation;
        sample(generation, 1234);
      }),
      button(labels[2], () => sample(previousGeneration.current, 9876)),
      button(labels[3], () => dispatch({
        type: "gates", gates: { ...gates, policyAllows: !state.gates.policyAllows },
      })),
      button(labels[4], () => dispatch({ type: "session", session: state.session === "1" ? "2" : "1" })),
    );
  }

  createRoot(document.getElementById("root")).render(h(Fixture));
});
