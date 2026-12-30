import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { OrganizationView } from "../../src/components/management/OrganizationView.tsx";
import { TeamProvider } from "../../src/components/management/teams/TeamPanel.tsx";
import "../../src/components/management/klic.css";

const path = "/synthetic/organization/teams";

async function request(command, signal) {
  const timeout = AbortSignal.timeout(5000);
  const response = await fetch(path, {
    method: command === undefined ? "GET" : "POST",
    credentials: "omit",
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    ...(command === undefined ? {} : {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    }),
  });
  if (!response.ok) {
    throw Object.assign(new Error("Synthetic team request rejected"), { status: response.status });
  }
  return response.json();
}

const initial = await request();
const session = {
  organization: { id: initial.organizationId, label: "Synthetic organization" },
  principal: { id: initial.principalId, label: "Synthetic administrator", role: "admin" },
  permissions: { organization: true, clients: false },
  scopeRevision: initial.scopeRevision,
  scope: { sites: [], groups: [], os: [] },
  syncedAt: new Date(initial.directorySyncedAt).toISOString(),
};
const transport = {
  load: signal => request(undefined, signal),
  save: (command, signal) => request(command, signal),
};
createRoot(document.getElementById("root")).render(h(TeamProvider, { transport },
  h(OrganizationView, { organization: { kind: "ready", data: session }, onRetry: () => {} }),
));
