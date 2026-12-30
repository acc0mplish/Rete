import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { RelayDiagnostics, RelayDraftHint } from "../../src/components/RelayDiagnostics";
import { relayCompatibility } from "../../src/lib/relay-compatibility";

const root = createRoot(document.querySelector("main"));

window.renderRelayCompatibility = (lang, web, compatibility, problem = null) => {
  document.documentElement.lang = lang;
  flushSync(() => root.render(createElement(RelayDiagnostics, { lang, web, compatibility, problem })));
};

window.renderRelayDraft = (lang, address) => {
  document.documentElement.lang = lang;
  flushSync(() => root.render(createElement(RelayDraftHint, { address, lang })));
};

window.evaluateRelayCompatibility = relayCompatibility;
