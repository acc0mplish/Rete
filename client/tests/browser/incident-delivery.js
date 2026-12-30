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

function render(incident = sample, currentKey = authorityKey, readKey = authorityKey, selectedId = incidentId) {
  flushSync(() => root.render(createElement(IncidentDelivery, {
    locale, incidentId: selectedId, authorityKey: currentKey,
    read: { authorityKey: readKey, incident },
  })));
}

const resolved = { ...sample, state: "resolved" };
const recovery = { kind: "confirmed", checkedAt: openedAt + 120_000 };

window.incidentDeliveryFixture = {
  source: source => render({ ...sample, source }),
  resolved: kind => render({
    ...resolved, source: kind === "device-streak" ? "device" : resolved.source,
    recovery: { ...recovery, kind },
  }),
  legacy: () => render(resolved),
  deny: () => render({ ...resolved, recovery }, null),
  switchIdentity: () => render({ ...resolved, recovery }, "private-session-replacement"),
  switchIncident: () => render({ ...resolved, recovery }, authorityKey, authorityKey, "other-case"),
  mixed: () => render({ ...resolved, recovery: { ...recovery, deviceId: "private-proof-device" } }),
  stale: () => render({ ...resolved, recovery: { ...recovery, checkedAt: openedAt - 1 } }),
  unresolvedProof: () => render({ ...sample, recovery }),
  freshRead: () => render(
    { ...sample, source: "relay", state: "acknowledged", assignee: null, attempts: [] },
    "private-session-replacement", "private-session-replacement",
  ),
};
// Change only the source after rendering a valid proof. Denial must clear the whole panel.
for (const [kind, source] of [
  ["device-streak", "collector"], ["monitor-streak", "device"], ["confirmed", "device"],
]) {
  window.incidentDeliveryFixture.resolved(kind);
  if (!document.querySelector('[data-testid="incident-delivery-recovery"] time')) {
    throw new Error(`Missing initial recovery evidence for ${kind}`);
  }
  render({ ...resolved, source, recovery: { ...recovery, kind } });
  if (document.getElementById("root").hasChildNodes()) {
    throw new Error(`Stale incident panel after denying ${source} with ${kind}`);
  }
}
render();
