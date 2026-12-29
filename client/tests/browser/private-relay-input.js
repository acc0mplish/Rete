import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { PrivateRelayCheck } from "../../src/components/PrivateRelayCheck";

const lang = navigator.language.startsWith("ko") ? "ko" : "en";
document.documentElement.lang = lang;

createRoot(document.getElementById("root")).render(createElement(PrivateRelayCheck, {
  address: "saved-relay.invalid:41641",
  lang,
  web: false,
  saved: true,
}));
