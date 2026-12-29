import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { loadGuestView } from "../../src/modules/guest-view-entry.ts";

const root = document.getElementById("root");
if (root && location.origin === "https://rete-room-guest-fixture.invalid" &&
    location.pathname === "/guest" && !location.search && !location.hash && loadGuestView) {
  const { GuestView } = await loadGuestView();
  const language = navigator.language.toLowerCase().startsWith("ko") ? "ko" : "en";
  document.documentElement.lang = language;
  createRoot(root).render(createElement(GuestView, {
    language,
    gates: {
      includedInBuild: true,
      enabled: true,
      organizationAllows: true,
      entitled: true,
      supportsViewOnly: true,
    },
  }));
}
