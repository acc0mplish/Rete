import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../../src/components/management/ManagementShell.tsx";

const site = { id: "fixture-site", label: "시험 사업장" };
const scopeRevision = "fixture-scope";
const syncedAt = "2026-12-30T00:00:00.000Z";
const devices = ["fixture-device", "fixture-neighbor"].map(id => ({
  id, name: id, site, group: null, alias: null, owner: null, os: "macos",
  version: "1.0", lastReportAt: syncedAt, reportState: "normal",
}));
const missing = { kind: "missing", reason: "not-collected", observedAt: null };
let generation = 2;

function scoped(request) {
  if (request.scopeRevision !== scopeRevision || !(request.signal instanceof AbortSignal)) {
    throw new Error("Unexpected inventory scope");
  }
}

const inventory = {
  async getSession() { throw new Error("Unexpected session read"); },
  async listClients(_query, request) {
    scoped(request);
    return { ok: true, data: {
      asOf: syncedAt, scopeRevision, items: devices, total: devices.length, nextCursor: null,
      collection: [], planned: 0,
      counts: { normal: devices.length, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
    } };
  },
  async getDevice(id, request) {
    scoped(request);
    const row = devices.find(device => device.id === id);
    if (!row) return { ok: false, error: { status: 404, code: "not-found" } };
    return { ok: true, data: { scopeRevision, device: {
      ...row, collectionOutage: null, enrollment: { generation, events: [] },
      profile: missing, lastError: missing, history: missing, capabilities: [],
    } } };
  },
};

const root = createRoot(document.getElementById("root"));
function render({ supported, role = "admin", revision = "fixture-session", nextGeneration = generation } = {}) {
  generation = nextGeneration;
  root.render(createElement(ManagementShell, {
    inventory, sessionRevision: revision,
    liveSession: { kind: "ready", refreshing: false, data: {
      deviceAuditExportSupported: supported, scopeRevision, syncedAt,
      principal: { id: "fixture-admin", label: "시험 관리자", role },
      organization: { id: "fixture-org", label: "시험 조직" },
      permissions: { clients: true, organization: role === "admin" },
      scope: { sites: [site], groups: [], os: [] },
    } },
    onSignIn: () => { throw new Error("Unexpected sign-in"); },
    onLogout: () => { throw new Error("Unexpected sign-out"); },
  }));
}

const fetchRequest = window.fetch.bind(window);
let hold = false;
let release;
window.fetch = async (input, options) => {
  const defer = hold && input === "/api/management/audit-export";
  if (defer) hold = false;
  const response = await fetchRequest(input, options);
  if (!defer) return response;
  const value = await response.json();
  // Deliver the synthetic response even after the original request was aborted.
  await new Promise(resolve => { release = resolve; });
  return Response.json(value);
};
window.auditFixture = {
  render,
  holdExport: () => { hold = true; },
  exportHeld: () => typeof release === "function",
  releaseExport: () => { release(); release = undefined; },
};
render();
