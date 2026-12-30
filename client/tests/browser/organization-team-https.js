import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { OrganizationView } from "../../src/components/management/OrganizationView.tsx";
import { TeamProvider } from "../../src/components/management/teams/TeamPanel.tsx";
import "../../src/components/management/klic.css";

document.documentElement.lang = "en";
const path = "/synthetic/organization/teams";

function send(command, signal, action = command === undefined ? "read" : "change") {
  const headers = {};
  if (action !== null) headers["X-Rete-Team-Action"] = action;
  if (command !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(5000);
  return fetch(path, {
    method: command === undefined ? "GET" : "POST",
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    headers,
    body: command === undefined ? undefined : JSON.stringify(command),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

async function request(command, signal) {
  const response = await send(command, signal);
  if (!response.ok) {
    throw Object.assign(new Error("Synthetic team request rejected"), { status: response.status });
  }
  return response.json();
}

const transport = {
  load: signal => request(undefined, signal),
  save: (command, signal) => request(command, signal),
};

function Probes({ initial }) {
  const { organizationId, principalId, scopeRevision, version } = initial;
  const command = {
    organizationId, principalId, scopeRevision, version,
    memberId: "viewer", action: "assign", teamId: "second",
  };
  const sessionCookieVisible = document.cookie.split(";").some(
    pair => pair.trimStart().startsWith("__Host-rete-session="),
  );

  return h("aside", null,
    h("output", { "data-testid": "team-js-session-cookie" }, String(sessionCookieVisible)),
    ...[["missing", null], ["incorrect", "read"]].map(([id, action]) =>
      h("button", {
        key: id, type: "button", "data-testid": `team-acl-${id}`,
        onClick: () => { void send(command, undefined, action).catch(() => {}); },
      }, `Check ${id} action header`)),
  );
}

const root = createRoot(document.getElementById("root"));
try {
  const initial = await request();
  const session = {
    organization: { id: initial.organizationId, label: "Synthetic organization" },
    principal: { id: initial.principalId, label: "Synthetic administrator", role: "admin" },
    permissions: { organization: true, clients: false },
    scopeRevision: initial.scopeRevision,
    scope: { sites: [], groups: [], os: [] },
    syncedAt: new Date(initial.directorySyncedAt).toISOString(),
  };
  root.render(h(TeamProvider, { transport },
    h(OrganizationView, { organization: { kind: "ready", data: session }, onRetry: () => {} }),
    h(Probes, { initial }),
  ));
} catch (error) {
  if (error.status !== 401 && error.status !== 403) throw error;
  root.render(h("p", { role: "status", "data-testid": "team-start-denied" },
    "Access to the team directory was denied."));
}
