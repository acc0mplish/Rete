import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { inventory, readConsoleSession } from "../../management/inventory.ts";
import { DeviceDetail } from "../../src/components/management/DeviceDetail.tsx";

const scopeRevision = "a".repeat(64);
const sessionRevision = "b".repeat(32);
const receivedAt = "2026-12-30T00:00:00.000Z";
const missing = { kind: "missing", reason: "not-collected", observedAt: null };
const evidence = { terminal: { version: 7, local: "allow", effective: "allow", receivedAt },
  "clipboard.text-image": null };
const device = {
  id: "pc1", name: "Fixture PC", os: "linux", version: "1.0.0", alias: null, group: null, tags: [],
  site: { id: "north", label: "North" }, reportState: "normal", collectionOutage: null,
  enrollment: { generation: 1, events: [] }, lastReportAt: receivedAt, capabilities: [],
  profile: missing, lastError: missing, history: missing,
};
const projection = {
  scopeRevision, organizationId: "fixture", deviceId: device.id, generation: 1,
  siteId: "north", groupId: null, reportSequence: 2,
  issued: { module: "terminal", version: 7, action: "allow",
    issuedAt: Date.parse("2026-12-26T23:59:59.000Z"), expiresAt: Date.parse("2026-12-27T00:00:00.000Z") },
  applied: { action: "allow", receivedAt, revocationSyncedAt: Date.parse(receivedAt) },
  expiry: "stale", revocation: "current", risk: "policy_denied",
};
let scenario;
window.fetch = async (path, options) => {
  const viewer = scenario === "viewer";
  const headers = { "X-Rete-Session-Revision": scenario === "otherLogin" && path !== "/api/management/me"
    ? "c".repeat(32) : sessionRevision, "X-Rete-Session-Remaining-Ms": "60000" };
  if (path === "/api/management/me") return Response.json({
    scopeRevision, organization: { id: "fixture" }, principal: { id: "fixture", role: viewer ? "viewer" : "admin" },
    permissions: { organization: !viewer, clients: true },
  }, { headers });
  if (path !== "/api/management/clients/pc1") throw new Error("Unexpected fetch");
  if (options.headers.get("X-Rete-Policy-Observation") !== (viewer ? null : "1")) {
    throw new Error("Unexpected policy observation header");
  }
  if (scenario === "failure") return Response.json({}, { status: 503, headers });
  const sequence = scenario === "replay" ? 1 : 2;
  return Response.json({ scopeRevision, device: {
    ...device, recentReports: [{ sequence, receivedAt, os: device.os, version: device.version }],
    ...(!viewer && { policyEvidence: evidence }),
  }, ...(scenario !== "legacy" && { policyFreshness: { ...projection, reportSequence: sequence } }) }, { headers });
};

const root = createRoot(document.getElementById("root"));
async function show(next) {
  scenario = next;
  const session = await readConsoleSession();
  if (!session.result.ok) throw new Error("Expected fixture session");
  const result = await inventory.getDevice(device.id, { scopeRevision,
    ...(session.result.data.principal.role === "admin" && { includePolicy: true }) });
  if (result.ok === (next === "failure")) throw new Error("Unexpected detail result");
  flushSync(() => root.render(createElement(DeviceDetail, {
    id: device.id, detail: result.ok
      ? { kind: "ready", data: result.data.device, refreshing: next === "refreshing" }
      : { kind: "error", error: result.error },
    layout: "page", onClose() {}, onRetry() {}, onRegisterHeading() {},
  })));
}

window.policyDetailFreshnessFixture = { show };
await show("freshness");
