import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../../src/components/management/ManagementShell.tsx";

const site = { id: "fixture-site", label: "Fixture site" };
const scopeRevision = "fixture-scope";
const ids = ["device-01", "device-010"];
const reportTime = "2026-12-30T00:00:00.000Z";
const rows = ids.map(id => ({
  id, name: id, site, group: null, alias: null, owner: null, os: "macos",
  version: "1.0", lastReportAt: reportTime, reportState: "normal",
}));
const missing = { kind: "missing", reason: "not-collected", observedAt: null };
const reads = [];
const pending = new Map();
const unexpected = [];
const account = {
  principal: { id: "fixture-viewer", label: "Fixture viewer", role: "viewer" },
  organization: { id: "fixture-org", label: "Fixture organization" },
  permissions: { clients: true, organization: false },
  scope: { sites: [site], groups: [], os: [{ id: "macos", label: "macOS" }] },
  scopeRevision, syncedAt: reportTime,
};

function checkScope(request) {
  if (request.scopeRevision !== scopeRevision || !(request.signal instanceof AbortSignal)) {
    unexpected.push("Invalid inventory scope or signal");
    throw new Error(unexpected.at(-1));
  }
}

const inventory = {
  async getSession() {
    unexpected.push("Unexpected session read");
    throw new Error(unexpected.at(-1));
  },
  async listClients(_query, request) {
    checkScope(request);
    return { ok: true, data: {
      asOf: reportTime, scopeRevision, items: rows, total: rows.length, nextCursor: null,
      collection: [], planned: 0,
      counts: { normal: rows.length, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
    } };
  },
  getDevice(id, request) {
    checkScope(request);
    const row = rows.find(item => item.id === id);
    if (!row) {
      unexpected.push("Unexpected device read");
      throw new Error(unexpected.at(-1));
    }
    const index = reads.push(id) - 1;
    // Resolve even after abort to exercise the product's stale-response guard.
    return new Promise(resolve => pending.set(index, { row, resolve, signal: request.signal }));
  },
};

const root = createRoot(document.getElementById("root"));
function render(authorized) {
  root.render(createElement(ManagementShell, {
    inventory,
    liveSession: authorized
      ? { kind: "ready", data: account, refreshing: false }
      : { kind: "error", error: { status: 401, code: "unauthenticated" } },
    onLogout: () => unexpected.push("Unexpected sign-out action"),
    onSignIn: () => unexpected.push("Unexpected sign-in action"),
  }));
}

window.supportFixture = {
  reads, unexpected,
  revoke: () => render(false),
  aborted: index => pending.get(index)?.signal.aborted,
  finish({ index, state = "healthy", minute = 0, generation = 1 }) {
    const { row, resolve } = pending.get(index);
    pending.delete(index);
    if (state === "no-data") {
      resolve({ ok: false, error: { status: 503, code: "unavailable" } });
      return;
    }
    const receivedAt = new Date(Date.parse(reportTime) + minute * 60_000).toISOString();
    const degraded = state === "locked";
    resolve({ ok: true, data: { scopeRevision, device: {
      ...row, lastReportAt: receivedAt, collectionOutage: null,
      enrollment: { generation, events: [] },
      reportControl: {
        id: row.id, generation, revision: minute.toString(16).padStart(64, "0"), suspended: false, events: [],
      },
      profile: missing, lastError: missing, history: missing, capabilities: [],
      // Simulated lock is outside the report contract. The UI must still require local confirmation.
      lock: degraded ? "locked" : "unlocked",
      preflight: {
        receivedAt, arch: "arm64", requiredMiB: 256, space: "enough",
        screen: degraded ? "denied" : "granted", input: degraded ? "unknown" : "granted",
      },
    } } });
  },
};

render(true);
