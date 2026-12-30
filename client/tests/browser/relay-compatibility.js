import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { RelayDiagnostics } from "../../src/components/RelayDiagnostics";

const root = createRoot(document.querySelector("main"));

window.renderRelayCompatibility = (lang, web, compatibility, problem = null) => {
  document.documentElement.lang = lang;
  flushSync(() => root.render(createElement(RelayDiagnostics, { lang, web, compatibility, problem })));
};
