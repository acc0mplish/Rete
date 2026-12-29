import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../../src/components/management/ManagementShell.tsx";

const syncedAt = "2026-12-30T00:00:00.000Z";
const site = { id: "test-site", label: "Test site" };
const root = createRoot(document.getElementById("root"));
const inventory = {
  async getSession() { throw new Error("Unexpected session read"); },
  async listClients(_query, { scopeRevision }) {
    return { ok: true, data: {
      asOf: syncedAt, scopeRevision, items: [], total: 0, nextCursor: null, collection: [], planned: 0,
      counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
    } };
  },
  async getDevice() { throw new Error("Unexpected device read"); },
};

function render({
  supported, role = "admin", sessionRevision = "a".repeat(32), scopeRevision = "test-scope",
  principalId = "test-staff", organizationId = "test-company", organization = role === "admin",
} = {}) {
  root.render(createElement(ManagementShell, {
    inventory, sessionRevision,
    liveSession: { kind: "ready", refreshing: false, data: {
      supportPreviewSupported: supported, scopeRevision, syncedAt,
      principal: { id: principalId, label: "Test member", role },
      organization: { id: organizationId, label: "Test organization" },
      permissions: { clients: true, organization },
      scope: { sites: [site], groups: [], os: [] },
    } },
    onSignIn() { throw new Error("Unexpected sign-in"); },
    onLogout() { throw new Error("Unexpected sign-out"); },
  }));
}

const fetchRequest = window.fetch.bind(window);
let holdPath;
let held;
window.fetch = async (input, options) => {
  const defer = input === holdPath;
  if (defer) holdPath = undefined;
  const response = await fetchRequest(input, options);
  if (!defer) return response;
  const value = await response.json();
  const status = response.status;
  await new Promise(resolve => { held = { resolve, signal: options.signal }; });
  return Response.json(value, { status });
};

window.supportFixture = {
  render,
  hold(path) { holdPath = "/api/management/support-" + path; },
  isHeld: () => !!held,
  isAborted: () => held?.signal.aborted === true,
  release() { held.resolve(); held = undefined; },
};
render();
