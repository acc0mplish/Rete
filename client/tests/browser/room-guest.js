import "../../src/components/management/klic.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { RoomGuest } from "../../src/components/RoomGuest.tsx";

createRoot(document.getElementById("root")).render(createElement(RoomGuest, {
  source: location.origin,
  language: navigator.language.startsWith("ko") ? "ko" : "en",
  gates: {
    includedInBuild: true,
    enabled: true,
    organizationAllows: true,
    entitled: true,
    supportsViewOnly: true,
  },
}));
