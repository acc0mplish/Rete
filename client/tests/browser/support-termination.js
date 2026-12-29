import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { SupportTermination } from "../../src/components/management/SupportTermination.tsx";

const root = createRoot(document.getElementById("root"));
const active = { id: "direct", siteId: "west", transport: "direct", state: "active" };
const relay = { id: "relay", siteId: "west", transport: "relay" };
const scenarios = {
  offline: { state: "unreached", reason: "host-unavailable",
    cleanup: { input: "pending", transfer: "pending", grant: "pending" } },
  partial: { state: "pending", reason: "cleanup-incomplete",
    cleanup: { input: "confirmed", transfer: "pending", grant: "pending" } },
  receipt: { state: "pending", reason: "awaiting-receipt",
    cleanup: { input: "confirmed", transfer: "confirmed", grant: "confirmed" } },
  done: { state: "terminated", reason: "confirmed",
    cleanup: { input: "confirmed", transfer: "confirmed", grant: "confirmed" } },
};

window.terminationFixture = (language, scenario) => root.render(createElement(SupportTermination, {
  language, rows: scenario === "hidden" ? null : [active, { ...relay, ...scenarios[scenario] }],
}));
window.terminationFixture("en", "offline");
