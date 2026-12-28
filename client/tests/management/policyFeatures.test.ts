import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  DeviceRecord,
  PolicyAction,
  PolicyModule,
  RecentReport,
  ReportedFeatureStatus,
} from "../../src/components/management/contracts.ts";
import { policyFeatureRows, type PolicyFeatureRow } from "../../src/components/management/policyFeatures.ts";

const latestAt = "2026-12-27T00:20:00.000Z";
const earlierAt = "2026-12-27T00:10:00.000Z";
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const site = { id: "site-1", label: "합성 사업장" };
const modules = ["terminal", "clipboard.text-image"] as const satisfies readonly PolicyModule[];

function report(sequence: number, receivedAt = latestAt): RecentReport {
  return { sequence, receivedAt, os: "windows", version: "1.0.0" };
}

function policy(effective: PolicyAction, version = 4) {
  return { local: "allow" as const, effective, version };
}

const device: DeviceRecord = {
  id: "synthetic-installation",
  name: "합성 기기",
  alias: null,
  site,
  group: null,
  owner: null,
  os: "windows",
  version: "1.0.0",
  lastReportAt: latestAt,
  reportState: "normal",
  collectionOutage: null,
  profile: missing,
  capabilities: [],
  lastError: missing,
  history: missing,
  reportControl: {
    id: "synthetic-installation", generation: 2, suspended: false, revision: "synthetic", events: [],
  },
  recentReports: [report(20), report(10, earlierAt)],
  policyEvidence: {
    terminal: { ...policy("deny", 90), receivedAt: latestAt },
    "clipboard.text-image": { ...policy("allow", 91), receivedAt: latestAt },
  },
  policyHistory: [
    { sequence: 20, observation: null },
    { sequence: 10, observation: { "clipboard.text-image": policy("allow", 3) } },
  ],
  featureHistory: [{ sequence: 10, modules: { terminal: "available" } }],
};

test("classifies every supported status and policy action for both modules", () => {
  const cases = [
    ["available", "review", "other", "other"],
    ["policy-blocked", "other", "other", "review"],
    ["not-included", "other", "other", "other"],
    ["permission-required", "other", "other", "other"],
  ] as const satisfies readonly (readonly [
    ReportedFeatureStatus, PolicyFeatureRow["kind"], PolicyFeatureRow["kind"], PolicyFeatureRow["kind"],
  ])[];

  for (const [status, deny, approval, allow] of cases) {
    for (const [effective, kind] of [
      ["deny", deny], ["approval_required", approval], ["allow", allow],
    ] as const) {
      const data: DeviceRecord = {
        ...device,
        recentReports: [report(20)],
        policyHistory: [{ sequence: 20, observation: {
          terminal: policy(effective), "clipboard.text-image": policy(effective, 5),
        } }],
        featureHistory: [{ sequence: 20, modules: {
          terminal: status, "clipboard.text-image": status, "core.host": "not-applicable",
        } }],
      };
      assert.deepEqual(policyFeatureRows(data), modules.map((module, index): PolicyFeatureRow => ({
        sequence: 20, receivedAt: latestAt, module, status, effective, version: 4 + index, kind,
      })), `${status} / ${effective}`);
    }
  }
});

test("keeps sequence gaps and partial history without borrowing current or cross-module evidence", () => {
  const expected: readonly PolicyFeatureRow[] = [
    { sequence: 20, receivedAt: latestAt, module: "terminal",
      status: null, effective: null, version: null, kind: "missing" },
    { sequence: 20, receivedAt: latestAt, module: "clipboard.text-image",
      status: null, effective: null, version: null, kind: "missing" },
    { sequence: 10, receivedAt: earlierAt, module: "terminal",
      status: "available", effective: null, version: null, kind: "missing" },
    { sequence: 10, receivedAt: earlierAt, module: "clipboard.text-image",
      status: null, effective: "allow", version: 3, kind: "missing" },
  ];

  const snapshot = structuredClone(device);
  assert.deepEqual(policyFeatureRows(device), expected);
  assert.deepEqual(device, snapshot);
  assert.deepEqual(policyFeatureRows(device), expected);
});

test("hides rows when any required evidence or current report eligibility is absent", () => {
  const overrides = {
    noCurrentEvidence: { policyEvidence: undefined },
    noPolicyHistory: { policyHistory: undefined },
    noFeatureHistory: { featureHistory: undefined },
    noReportHistory: { recentReports: undefined },
    suspended: { reportSuspended: true },
    suspendedByControl: { reportControl: {
      id: device.id, generation: 2, suspended: true, revision: "synthetic", events: [],
    } },
    outage: { collectionOutage: { site, lastConfirmedAt: latestAt } },
    delayed: { reportState: "delayed" },
    staleLatestTime: { lastReportAt: earlierAt },
  } satisfies Record<string, Partial<DeviceRecord>>;

  for (const [label, override] of Object.entries(overrides)) {
    assert.deepEqual(policyFeatureRows({ ...device, ...override }), [], label);
  }
});

test("accepts 20 reports and rejects a 21st report", () => {
  const reports = Array.from({ length: 21 }, (_, index) =>
    report(Number.MAX_SAFE_INTEGER - index, new Date(Date.parse(latestAt) - index).toISOString()));
  const history = reports.map(({ sequence }) => ({ sequence, observation: null }));
  const data: DeviceRecord = {
    ...device,
    recentReports: reports.slice(0, 20),
    policyHistory: history.slice(0, 20),
    featureHistory: [{ sequence: reports[0].sequence, modules: { terminal: "available" } }],
  };
  const rows = policyFeatureRows(data);
  assert.equal(rows.length, 40);
  assert.equal(rows[0]?.sequence, Number.MAX_SAFE_INTEGER);
  assert.equal(rows[39]?.sequence, reports[19].sequence);
  assert.deepEqual(policyFeatureRows({ ...data, recentReports: reports, policyHistory: history }), []);
});

test("rejects invalid sequence values even when every history agrees", () => {
  for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(policyFeatureRows({
      ...device,
      recentReports: [report(sequence)],
      policyHistory: [{ sequence, observation: null }],
      featureHistory: [{ sequence, modules: { terminal: "available" } }],
    }), [], String(sequence));
  }
});

test("rejects contradictory or invalid historical evidence as a whole", () => {
  const feature = { sequence: 10, modules: { terminal: "available" } } as const;
  const overrides = {
    duplicateReports: { recentReports: [report(20), report(20, earlierAt)] },
    ascendingReports: {
      recentReports: [report(10), report(20, earlierAt)],
      policyHistory: [{ sequence: 10, observation: null }, { sequence: 20, observation: null }],
    },
    policyMissingReport: { policyHistory: [{ sequence: 20, observation: null }] },
    policyWrongSequence: { policyHistory: [
      { sequence: 20, observation: null }, { sequence: 9, observation: null },
    ] },
    orphanFeature: { featureHistory: [{ ...feature, sequence: 9 }] },
    duplicateFeature: { featureHistory: [feature, feature] },
    ascendingFeatures: { featureHistory: [feature, { ...feature, sequence: 20 }] },
    malformedTime: { recentReports: [report(20), report(10, "invalid")] },
    nonCanonicalTime: { recentReports: [report(20), report(10, "2026-12-27T00:10:00Z")] },
    unsupportedStatus: { featureHistory: [{ sequence: 10, modules: { terminal: "not-applicable" } }] },
    invalidPolicyVersion: { policyHistory: [
      { sequence: 20, observation: null }, { sequence: 10, observation: { terminal: policy("deny", 0) } },
    ] },
    contradictoryPolicy: { policyHistory: [
      { sequence: 20, observation: null },
      { sequence: 10, observation: { terminal: { ...policy("allow"), local: "deny" } } },
    ] },
  } satisfies Record<string, Partial<DeviceRecord>>;

  for (const [label, override] of Object.entries(overrides)) {
    assert.deepEqual(policyFeatureRows({ ...device, ...override }), [], label);
  }
});
