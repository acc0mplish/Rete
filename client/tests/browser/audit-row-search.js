import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../../src/components/management/ManagementShell.tsx";
import { inventory as liveInventory } from "../../management/inventory.ts";

const root = createRoot(document.getElementById("root"));
const site = { id: "fixture-site", label: "시험 사업장" };
const missing = { kind: "missing", reason: "not-collected", observedAt: null };

function render({
  revision = "fixture-session", scopeRevision = "fixture-scope", generation = 2, teamAudit = false,
} = {}) {
  const syncedAt = new Date().toISOString();
  const devices = ["fixture-device", "fixture-neighbor"].map(id => ({
    id, name: id, site, group: null, alias: null, owner: null, os: "macos",
    version: "1.0", lastReportAt: syncedAt, reportState: "normal",
  }));
  const inventory = {
    ...(teamAudit ? { teamBook: liveInventory.teamBook, listTeamBookAudit: liveInventory.listTeamBookAudit } : {}),
    async getSession() { throw new Error("Unexpected session read"); },
    async listClients() {
      return { ok: true, data: {
        asOf: syncedAt, scopeRevision, items: devices, total: devices.length, nextCursor: null,
        collection: [], planned: 0,
        counts: { normal: 2, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
      } };
    },
    async getDevice(id) {
      const row = devices.find(device => device.id === id);
      if (!row) return { ok: false, error: { status: 404, code: "not-found" } };
      return { ok: true, data: { scopeRevision, device: {
        ...row, collectionOutage: null, enrollment: { generation, events: [] },
        ...(teamAudit ? {
          editVersion: "a".repeat(64),
          reportControl: { id, generation, suspended: false, revision: "fixture-control", events: [] },
        } : {}),
        profile: missing, lastError: missing, history: missing, capabilities: [],
      } } };
    },
  };
  flushSync(() => root.render(createElement(ManagementShell, {
    inventory, sessionRevision: revision,
    liveSession: { kind: "ready", refreshing: false, data: {
      deviceAuditExportSupported: true, teamBookSupported: teamAudit, scopeRevision, syncedAt,
      principal: { id: "fixture-admin", label: "시험 관리자", role: "admin" },
      organization: { id: "fixture-org", label: "시험 조직" },
      permissions: { clients: true, organization: true },
      scope: { sites: [site], groups: [], os: [] },
    } },
    onSignIn: () => { throw new Error("Unexpected sign-in"); },
    onLogout: () => { throw new Error("Unexpected sign-out"); },
  })));
}

window.auditRowFixture = { render, open: id => { location.hash = "#/manage/clients/" + id; } };
render();
