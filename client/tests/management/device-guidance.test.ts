import assert from "node:assert/strict";
import { test } from "node:test";
import { detailGuidance, deviceGuidance } from "../../src/components/management/device-guidance.ts";
import type {
  CollectionOutage, DeviceRecord, DeviceRow, PolicyAction, PolicyEvidence,
} from "../../src/components/management/contracts.ts";

const receivedAt = "2026-12-27T00:00:00Z";
const row: DeviceRow = {
  id: "a", name: "단말 A", alias: null, owner: null, group: null,
  site: { id: "east", label: "동부" }, os: "linux", version: "1",
  lastReportAt: receivedAt, reportState: "normal",
};
const outage: CollectionOutage = { site: row.site, lastConfirmedAt: receivedAt };
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  ...row, collectionOutage: null, profile: missing, capabilities: [],
  lastError: missing, history: missing,
};
const belowTarget = { target: "2", state: "below" } as const;
const featureReport = { id: "terminal", status: "policy-blocked" } as const;
const policyReport = "clipboard.text-image:deny";
const suspended = {
  id: row.id, generation: 1, revision: "r1", suspended: true, events: [],
};
const policyEntry = (effective: PolicyAction) => ({
  effective, local: "deny" as const, version: 1, receivedAt,
});
type Capability = DeviceRecord["capabilities"][number];
const capability = (id: string, reportedStatus?: Capability["reportedStatus"]): Capability => ({
  id, label: id, reportedStatus, available: { kind: "observed", value: false, observedAt: receivedAt },
});

test("list guidance prioritizes suspension, same-site outage and report state over version and filters", () => {
  const base: DeviceRow = { ...row, versionTarget: belowTarget, featureReport, policyReport };
  const foreignOutage = { ...outage, site: { ...outage.site, id: "west" } };
  assert.equal(deviceGuidance({ ...base, reportSuspended: true, reportState: "pending" }, outage).label, "보고 정지 확인");
  assert.equal(deviceGuidance({ ...base, reportState: "never-reported" }, outage).label, "사업장 수집 확인");
  for (const [reportState, label] of [
    ["pending", "수집 상태 확인"],
    ["never-reported", "첫 보고 확인"],
    ["long-unreported", "장기 미보고 확인"],
    ["delayed", "보고 지연 확인"],
  ] as const) {
    assert.equal(deviceGuidance({ ...base, reportState }, foreignOutage).label, label);
  }
  assert.equal(deviceGuidance(base, foreignOutage).area, "version");
  assert.match(deviceGuidance(base, null).detail, /2/);
});

test("list guidance distinguishes selected feature and policy reports", () => {
  for (const [value, expected] of [
    ["deny", "거부"], ["approval_required", "승인 필요"], ["unknown", "미확인"], ["allow", "허용"],
  ] as const) {
    const filtered: DeviceRow = { ...row, policyReport: `clipboard.text-image:${value}` };
    const guidance = deviceGuidance(filtered, null);
    assert.equal(guidance.area, "policy");
    assert.match(guidance.detail, new RegExp(`클립보드.*${expected}`));
    assert.doesNotMatch(guidance.detail, /위반/);
    assert.equal(deviceGuidance({ ...filtered, featureReport }, null).area, "features");
    assert.match(deviceGuidance({ ...filtered, featureReport: { id: "terminal", status: "unknown" } }, null).detail, /미확인/);
    assert.equal(deviceGuidance({ ...filtered, featureReport: { id: "terminal", status: "available" } }, null).area, "policy");
  }
});

test("viewer detail prioritizes suspension over stale capabilities without report control", () => {
  const viewer: DeviceRecord = {
    ...device, reportState: "normal", reportSuspended: true,
    capabilities: [capability("terminal", "policy-blocked")],
  };
  assert.equal(detailGuidance(viewer).label, "보고 정지 확인");
});

test("detail uses its own current report control, outage, version and evidence", () => {
  const current: DeviceRecord = {
    ...device, reportSuspended: true, featureReport, policyReport,
    collectionOutage: { ...outage, site: { ...row.site, id: "west" } },
    reportControl: { ...suspended, suspended: false },
    recentReports: [{ sequence: 1, receivedAt, os: "linux", version: "0" }],
  };
  assert.deepEqual(detailGuidance(current), detailGuidance(device));
  assert.equal(detailGuidance({ ...current, reportControl: suspended, collectionOutage: outage }).label, "보고 정지 확인");
  assert.equal(detailGuidance({ ...current, collectionOutage: outage }).label, "사업장 수집 확인");
  assert.equal(detailGuidance({ ...current, reportState: "pending", versionTarget: belowTarget }).area, "report");
  assert.equal(detailGuidance({ ...current, versionTarget: belowTarget, capabilities: [capability("terminal", "policy-blocked")] }).area, "version");
  assert.doesNotMatch(detailGuidance(current).detail, /설치 성공|연결 성공|기능 성공|정책 성공/);
});

test("detail ranks reported feature restrictions before policy and breaks ties by module order", () => {
  const checks = [
    capability("core.host", "policy-blocked"),
    capability("clipboard.text-image", "permission-required"),
    capability("terminal", "not-included"),
    capability("core.host", "not-applicable"),
  ];
  for (const [index, expected] of ["정책 차단", "현장 권한", "포함되지", "해당 없음"].entries()) {
    const guidance = detailGuidance({
      ...device, capabilities: checks.slice(index),
      policyEvidence: { terminal: policyEntry("deny"), "clipboard.text-image": null },
    });
    assert.equal(guidance.area, "features");
    assert.match(guidance.detail, new RegExp(expected));
    assert.doesNotMatch(guidance.detail, /장애|결함/);
  }
  const tied = [
    capability("core.host", "policy-blocked"),
    capability("clipboard.text-image", "policy-blocked"),
    capability("terminal", "policy-blocked"),
  ];
  assert.match(detailGuidance({ ...device, capabilities: tied }).detail, /^터미널/);
  assert.match(detailGuidance({ ...device, capabilities: tied.slice(0, 2) }).detail, /^텍스트·이미지 클립보드/);
});

test("detail distinguishes an unreported feature field from restricted observation", () => {
  const terminal = capability("terminal");
  assert.match(detailGuidance({ ...device, capabilities: [terminal] }).detail, /보고되지 않았습니다/);
  assert.match(detailGuidance({
    ...device, capabilities: [{ ...terminal, available: { ...missing, reason: "forbidden" } }],
  }).detail, /미확인/);
});

test("detail ranks current effective policy values, skips absent fields and identifies null as unknown", () => {
  const entries = [policyEntry("deny"), policyEntry("approval_required"), null, policyEntry("allow")] as const;
  for (const [index, entry] of entries.entries()) {
    for (const later of entries.slice(index)) {
      const guidance = detailGuidance({
        ...device, policyEvidence: { terminal: later, "clipboard.text-image": entry },
      });
      assert.equal(guidance.area, "policy");
      assert.match(guidance.detail, later === entry ? /^터미널/ : /^텍스트·이미지 클립보드/);
    }
  }
  const allowOnly = { "clipboard.text-image": policyEntry("allow") } as PolicyEvidence;
  assert.match(detailGuidance({ ...device, policyEvidence: allowOnly }).detail, /클립보드.*허용/);
  assert.equal(detailGuidance({ ...device, policyEvidence: {} as PolicyEvidence }).area, "report");
  const unknown = detailGuidance({
    ...device, policyEvidence: { terminal: null, "clipboard.text-image": policyEntry("allow") },
  });
  assert.match(unknown.detail, /터미널.*미확인/);
});

const hostNotApplicable = capability("core.host", "not-applicable");
const controller: DeviceRecord = {
  ...device,
  profile: { kind: "observed", value: "controller", observedAt: receivedAt },
  capabilities: [hostNotApplicable],
};

test("list guidance skips host non-applicability while preserving policy and higher priorities", () => {
  const filtered: DeviceRow = { ...row, featureReport: { id: "core.host", status: "not-applicable" } };
  assert.deepEqual(deviceGuidance(filtered, null), deviceGuidance(row, null));
  assert.match(deviceGuidance({ ...filtered, policyReport }, null).detail, /클립보드.*거부/);
  assert.equal(deviceGuidance({ ...filtered, versionTarget: belowTarget }, null).area, "version");
  assert.equal(deviceGuidance({ ...filtered, reportState: "delayed" }, null).label, "보고 지연 확인");
  assert.equal(deviceGuidance(filtered, outage).label, "사업장 수집 확인");
  assert.equal(deviceGuidance({ ...filtered, reportSuspended: true }, outage).label, "보고 정지 확인");
});

test("detail guidance skips only a confirmed controller host and keeps other actions", () => {
  assert.deepEqual(detailGuidance(controller), detailGuidance(device));
  const withPolicy: DeviceRecord = {
    ...controller, policyEvidence: { terminal: policyEntry("deny"), "clipboard.text-image": null },
  };
  assert.match(detailGuidance(withPolicy).detail, /^터미널.*거부/);
  assert.match(detailGuidance({
    ...withPolicy, capabilities: [hostNotApplicable, capability("terminal", "permission-required")],
  }).detail, /^터미널.*현장 권한/);
  assert.match(detailGuidance({
    ...withPolicy, capabilities: [hostNotApplicable, capability("terminal")],
  }).detail, /^터미널.*보고되지 않았습니다/);
  assert.equal(detailGuidance({ ...withPolicy, versionTarget: belowTarget }).area, "version");
  assert.equal(detailGuidance({ ...withPolicy, reportState: "delayed" }).label, "보고 지연 확인");
  assert.equal(detailGuidance({ ...withPolicy, collectionOutage: outage }).label, "사업장 수집 확인");
  assert.equal(detailGuidance({
    ...withPolicy, collectionOutage: outage, reportControl: suspended,
  }).label, "보고 정지 확인");
});

test("detail guidance retains host advice when controller evidence is insufficient", () => {
  const incompleteEvidence: readonly Partial<DeviceRecord>[] = [
    { profile: missing },
    { profile: { kind: "observed", value: "host", observedAt: receivedAt } },
    { profile: { kind: "observed", value: "controller", observedAt: "2026-12-26T00:00:00Z" } },
    { capabilities: [hostNotApplicable, hostNotApplicable] },
  ];
  for (const override of incompleteEvidence) {
    const guidance = detailGuidance({ ...controller, ...override });
    assert.equal(guidance.area, "features");
    assert.match(guidance.detail, /^호스트.*해당 없음/);
  }
});
