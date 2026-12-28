import assert from "node:assert/strict";
import { test } from "node:test";
import { controllerHost, featureContext } from "../../src/components/management/featureContext.ts";
import type { CollectionOutage, DeviceRecord, DeviceRow } from "../../src/components/management/contracts.ts";

const receivedAt = "2026-12-27T00:00:00Z";
const equivalentTime = "2026-12-27T00:00:00.000Z";
const row: DeviceRow = {
  id: "controller-a", name: "단말 A", alias: null, owner: null, group: null,
  site: { id: "east", label: "동부" }, os: "linux", version: "1",
  lastReportAt: receivedAt, reportState: "normal",
};
const outage: CollectionOutage = { site: row.site, lastConfirmedAt: receivedAt };
const foreignOutage: CollectionOutage = { ...outage, site: { ...row.site, id: "west" } };
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const profile = { kind: "observed", value: "controller", observedAt: receivedAt } as const;
const availability = { kind: "observed", value: false, observedAt: receivedAt } as const;
const host = {
  id: "core.host", label: "호스트", available: availability, reportedStatus: "not-applicable",
} as const;
const controller: DeviceRecord = {
  ...row, collectionOutage: null, profile, capabilities: [host], lastError: missing, history: missing,
};

test("feature context prioritizes receipt, suspension and same-site outage in order", () => {
  const delayed: DeviceRow = { ...row, reportState: "delayed" };
  const suspended: DeviceRow = { ...delayed, reportSuspended: true };
  assert.match(featureContext({ ...suspended, lastReportAt: null }, outage), /수신 기록 없음/);
  assert.match(featureContext(suspended, outage), /보고 정지/);
  assert.match(featureContext(delayed, outage), /수집 장애/);
  assert.match(featureContext(delayed, foreignOutage), /보고 지연/);
});

test("feature context describes report states when collection at the device site is unaffected", () => {
  const cases: readonly [DeviceRow["reportState"], RegExp][] = [
    ["pending", /판정 보류/],
    ["delayed", /보고 지연/],
    ["long-unreported", /장기 미보고/],
    ["never-reported", /미보고/],
    ["normal", /마지막 보고 기준/],
  ];
  for (const [reportState, message] of cases) {
    const selected = { ...row, reportState };
    assert.match(featureContext(selected, null), message, reportState);
    assert.equal(featureContext(selected, foreignOutage), featureContext(selected, null), reportState);
  }
});

test("controller host requires unique, current and explicit non-applicability evidence", () => {
  const terminal = { ...host, id: "terminal", label: "터미널", reportedStatus: "permission-required" } as const;
  assert.equal(controllerHost(controller), true);
  assert.equal(controllerHost({ ...controller, capabilities: [terminal, host] }), true);

  const invalidEvidence: readonly [string, Partial<DeviceRecord>][] = [
    ["no receipt", { lastReportAt: null }],
    ["missing profile", { profile: missing }],
    ["different role", { profile: { ...profile, value: "host" } }],
    ["different profile timestamp text", { profile: { ...profile, observedAt: equivalentTime } }],
    ["no core.host", { capabilities: [terminal] }],
    ["duplicate core.host", { capabilities: [host, { ...host, available: missing }] }],
    ["missing availability", { capabilities: [{ ...host, available: missing }] }],
    ["available host", { capabilities: [{ ...host, available: { ...availability, value: true } }] }],
    ["different host timestamp text", { capabilities: [{ ...host, available: { ...availability, observedAt: equivalentTime } }] }],
    ["different feature status", { capabilities: [{ ...host, reportedStatus: "not-included" }] }],
    ["missing feature status", { capabilities: [{ id: host.id, label: host.label, available: availability }] }],
  ];
  for (const [reason, override] of invalidEvidence) {
    assert.equal(controllerHost({ ...controller, ...override }), false, reason);
  }
});
