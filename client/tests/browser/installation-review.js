import "../../src/styles.css";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { ManagementShell } from "../../src/components/management/ManagementShell.tsx";

const asOf = "2026-12-30T00:00:00.000Z";
const site = { id: "fixture-site", label: "시험 사업장" };
const nextSite = { id: "fixture-site-2", label: "교체 계정 사업장" };
const reads = [];
const pending = new Map();
const unexpected = [];
const root = createRoot(document.getElementById("root"));
let account = {
  principal: { id: "fixture-admin", label: "시험 관리자", role: "admin" },
  organization: { id: "fixture-org", label: "시험 조직" },
  permissions: { clients: true, organization: true },
  scope: { sites: [site], groups: [], os: [{ id: "macos", label: "macOS" }] },
  scopeRevision: "scope-1", syncedAt: asOf,
};

const active = {
  kind: "active", siteId: site.id, name: "Fixture".repeat(30), generation: 2,
  event: "replaced", recordedAt: asOf, lastReportAt: "2026-12-30T00:01:00.000Z",
  suspended: true, collectionOutage: true,
};
function rejectRequest(message) {
  unexpected.push(message);
  throw new Error(message);
}

function checkScope({ scopeRevision, signal }) {
  if (scopeRevision !== account.scopeRevision || !(signal instanceof AbortSignal)) {
    rejectRequest("Invalid inventory scope or signal");
  }
  return scopeRevision;
}

const inventory = {
  async getSession() {
    rejectRequest("Unexpected session read");
  },
  async listClients(_query, request) {
    const scopeRevision = checkScope(request);
    return { ok: true, data: {
      asOf, scopeRevision, items: [], total: 0, nextCursor: null, collection: [], planned: 0,
      counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
    } };
  },
  async getDevice() {
    rejectRequest("Unexpected device read");
  },
  getAssetLookup(id, request) {
    const revision = checkScope(request);
    const index = reads.push({ id, revision }) - 1;
    return new Promise(resolve => pending.set(index, { id, revision, resolve, signal: request.signal }));
  },
};

function render() {
  root.render(createElement(ManagementShell, {
    inventory,
    liveSession: { kind: "ready", refreshing: false, data: account },
    onLogout: () => unexpected.push("Unexpected logout"),
    onSignIn: () => unexpected.push("Unexpected sign-in"),
  }));
}

window.installationFixture = {
  reads, unexpected,
  aborted: index => pending.get(index)?.signal.aborted,
  replaceAccount() {
    account = {
      ...account,
      principal: { id: "fixture-admin-2", label: "교체 계정 관리자", role: "admin" },
      scope: { ...account.scope, sites: [nextSite] },
      scopeRevision: "scope-2",
    };
    render();
  },
  finish(index, kind = "active") {
    const request = pending.get(index);
    if (!request) rejectRequest(`No pending installation lookup at index ${index}`);
    const records = {
      active,
      nextActive: { ...active, siteId: nextSite.id, name: "Replacement account asset" },
      planned: { kind: "planned", siteId: site.id, name: "Fixture planned" },
      missing: null,
      retired: { kind: "retired", siteId: site.id, generation: 2, retiredAt: asOf },
      stale: { ...active, name: "stale-fixture-name" },
      foreign: { ...active, name: "foreign-fixture-name", siteId: "foreign-site" },
      wrongId: { ...active, name: "wrong-id-fixture-name" },
    };
    if (!Object.hasOwn(records, kind)) rejectRequest(`Unknown installation reply kind: ${kind}`);
    const { id, revision: scopeRevision, resolve } = request;
    pending.delete(index);
    resolve({ ok: true, data: { id: kind === "wrongId" ? "other-id" : id, asOf, scopeRevision, record: records[kind] } });
  },
};

render();
