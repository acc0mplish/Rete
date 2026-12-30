import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { createDeviceTransport } from "../../../management/scopedDevices/transport.ts";
import { OrganizationView } from "../../../src/components/management/OrganizationView.tsx";
import { DeviceProvider } from "../../../src/components/management/scopedDevices/DevicePanel.tsx";
import "../../../src/components/management/klic.css";

const root = createRoot(document.getElementById("root"));
const transport = createDeviceTransport();

try {
  const initial = await transport.request({ action: "list", query: "" }, AbortSignal.timeout(5000));
  const session = {
    organization: { id: initial.organizationId, label: "Synthetic Org" },
    principal: { id: initial.principalId, label: "Synthetic Admin", role: "admin" },
    scopeRevision: initial.scopeRevision,
    permissions: { clients: true, organization: true },
    scope: {
      sites: [{ id: "s1", label: "s1" }],
      groups: [{ id: "group-1", label: "group-1", siteId: "s1" }],
      os: [],
    },
    syncedAt: new Date(initial.directorySyncedAt).toISOString(),
  };
  root.render(h(DeviceProvider, { transport },
    h(OrganizationView, { organization: { kind: "ready", data: session }, onRetry: () => {} })));
} catch (error) {
  if (error?.status !== 401 && error?.status !== 403) throw error;
  root.render(h("p", { role: "status", "data-testid": "scoped-start-denied" },
    "Device access was denied."));
}
