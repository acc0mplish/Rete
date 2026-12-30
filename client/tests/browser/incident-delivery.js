import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { IncidentDelivery } from "../../src/components/management/IncidentDelivery.tsx";
import "../../src/components/management/klic.css";

const locale = new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en";
document.documentElement.lang = locale;
const root = createRoot(document.getElementById("root"));
const authorityKey = "private-session-original";
const incidentId = "private-case";
const openedAt = Date.UTC(2026, 11, 30);
const sample = {
  id: incidentId, source: "collector", state: "open", assignee: "private-account",
  deviceId: "private-device", organization: "private-org", site: "private-site",
  openedAt,
  attempts: [
    { route: "primary", attempt: 1, at: openedAt, status: "failed", destination: "private-recipient" },
    { route: "primary", attempt: 2, at: openedAt + 30_000, status: "delivered" },
    { route: "fallback", attempt: 1, at: openedAt + 60_000, status: "unknown" },
    { route: "fallback", attempt: 2, at: openedAt + 90_000, status: "pending" },
  ],
};

function render(incident = sample, currentKey = authorityKey, readKey = authorityKey) {
  flushSync(() => root.render(createElement(IncidentDelivery, {
    locale, incidentId, authorityKey: currentKey,
    read: { authorityKey: readKey, incident },
  })));
}

window.incidentDeliveryFixture = {
  source: source => render({ ...sample, source }),
  deny: () => render(sample, null),
  switchIdentity: () => render(sample, "private-session-replacement"),
  freshRead: () => render(
    { ...sample, source: "relay", state: "acknowledged", assignee: null, attempts: [] },
    "private-session-replacement", "private-session-replacement",
  ),
};
render();
