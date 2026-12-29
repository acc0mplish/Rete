import "../../src/styles.css";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PolicyEvidencePanel } from "../../src/components/management/PolicyEvidencePanel.tsx";

const scope = { scopeRevision: "a".repeat(64), organizationId: "fixture", deviceId: "pc1", generation: 1 };
const receivedAt = "2026-12-30T00:00:00.000Z";
const evidence = {
  terminal: { version: 7, local: "allow", effective: "allow", receivedAt },
  "clipboard.text-image": null,
};
const issued = {
  module: "terminal", version: 7, action: "allow",
  issuedAt: Date.parse("2026-12-26T23:59:59.000Z"),
  expiresAt: Date.parse("2026-12-27T00:00:00.000Z"),
};
const applied = { action: "allow", receivedAt, revocationSyncedAt: Date.parse(receivedAt) };
const stale = { ...scope, issued, applied, expiry: "stale", revocation: "current", risk: "policy_denied" };
const cases = {
  expiry: stale,
  revocation: { ...stale, issued: { ...issued, expiresAt: Date.parse("2026-12-31T00:00:00.000Z") },
    applied: { ...applied, revocationSyncedAt: issued.issuedAt }, expiry: "current", revocation: "stale" },
  edge: { ...stale, expiry: "retained", risk: null },
  missingReport: { ...stale, applied: null, revocation: "missing" },
  appliedDeny: { ...stale, applied: { ...applied, action: "deny" }, risk: null },
  missingSync: { ...stale, applied: { ...applied, revocationSyncedAt: null }, revocation: "missing" },
  missingIssue: { ...stale, issued: null, applied: null, expiry: "missing", revocation: "missing", risk: null },
  wrongScope: { ...stale, generation: 2 },
};
const root = createRoot(document.getElementById("root"));

async function show(scenario) {
  const body = await Response.json({
    scopeRevision: scope.scopeRevision,
    device: { policyEvidence: evidence, lastReportAt: receivedAt },
    policyFreshness: cases[scenario] ?? null,
  }).json();
  flushSync(() => root.render(createElement("div", { className: "mgmt-detail" },
    createElement(PolicyEvidencePanel, {
      evidence: body.device.policyEvidence, parseTimestamp: Date.parse,
      freshness: { projection: body.policyFreshness, scope, lastReportAt: body.device.lastReportAt },
    }),
  )));
}

window.policyFreshnessFixture = { show };
await show("expiry");
