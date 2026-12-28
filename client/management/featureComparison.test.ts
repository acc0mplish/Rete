import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { compareFeatures } from "../src/components/management/featureComparison.ts";
import type {
  DesktopHistoryEntry, DeviceRecord, FeatureHistoryEntry, RecentReport,
} from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1" };
const desktopRequest = { ...request, includeDesktopHistory: true } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const latest: RecentReport = {
  sequence: 8, receivedAt: "2099-01-01T00:08:00.000Z", os: "linux", version: "1.2.3",
};
const previous: RecentReport = { ...latest, sequence: 7, receivedAt: "2099-01-01T00:07:00.000Z" };
const older: RecentReport = { ...latest, sequence: 6, receivedAt: "2099-01-01T00:06:00.000Z" };
const build = {
  schemaVersion: 1, os: previous.os, version: previous.version, profile: "full",
  terminalExcluded: false, microphoneExcluded: false,
} as const;
const withoutBuild = { sequence: latest.sequence, build: null };
const previousBuild = { sequence: previous.sequence, build };
const olderBuild = { sequence: older.sequence, build };
const modules = {
  terminal: "available", "clipboard.text-image": "policy-blocked", "core.host": "not-included",
} as const satisfies FeatureHistoryEntry["modules"];
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;

function observed<T>(value: T, observedAt = latest.receivedAt) {
  return { kind: "observed", value, observedAt } as const;
}

function featureEvidence(profile: string, modules: FeatureHistoryEntry["modules"]) {
  return {
    profile: observed(profile),
    featureHistory: [{ sequence: latest.sequence, modules }],
    capabilities: Object.entries(modules).map(([id, reportedStatus]) => ({
      id, label: id, reportedStatus, available: observed(reportedStatus === "available"),
    })),
  };
}

const detail: DeviceRecord = {
  id: "pc_1", name: "Synthetic device", alias: null, site: { id: "site-1", label: "Synthetic site" },
  group: null, owner: null, os: latest.os, version: latest.version, lastReportAt: latest.receivedAt,
  reportState: "normal", collectionOutage: null, lastError: missing, history: missing,
  enrollment: { generation: 2, events: [] },
  ...featureEvidence("full", modules),
  recentReports: [latest, previous, older],
  desktopHistory: [withoutBuild, previousBuild, olderBuild],
};

function mockDetail(t: TestContext, device: DeviceRecord) {
  return t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "/api/management/clients/pc_1");
    assert.equal(new Headers(init.headers).get("X-Rete-Desktop-History"), "1");
    return Response.json({ ...request, device });
  });
}

async function compareDetail(t: TestContext, device: DeviceRecord) {
  mockDetail(t, device);
  const result = await inventory.getDevice(detail.id, desktopRequest);
  assert.ok(result.ok, JSON.stringify(result));
  return compareFeatures(result.data.device);
}

test("desktop history opt-in compares latest feature statuses against only the immediate prior build", async t => {
  assert.deepEqual(await compareDetail(t, detail), {
    reason: null, cell: "full-linux", previous, previousProfile: "full", currentProfile: "full",
    rows: [
      { id: "terminal", roles: ["Host", "Controller"], status: "available", mismatch: false },
      { id: "clipboard.text-image", roles: ["Host", "Controller"], status: "policy-blocked", mismatch: false },
      { id: "core.host", roles: ["Host"], status: "not-included", mismatch: true },
    ],
  });
});

test("a prior profile change discloses both profiles without feature rows", async t => {
  const prior = { ...previousBuild, build: { ...build, profile: "agent" } } as const;
  assert.deepEqual(await compareDetail(t, { ...detail, desktopHistory: [withoutBuild, prior, olderBuild] }), {
    reason: "profile", cell: null, previous, previousProfile: "agent", currentProfile: "full", rows: [],
  });
});

test("an older build cannot substitute for a missing immediate prior build", async t => {
  const desktopHistory = [withoutBuild, { sequence: previous.sequence, build: null }, olderBuild];
  assert.deepEqual(await compareDetail(t, { ...detail, desktopHistory }), {
    reason: "missing", cell: null, previous: null, previousProfile: null, currentProfile: "full", rows: [],
  });
});

const missingEvidence: readonly [string, Partial<DeviceRecord>][] = [
  ["viewer without enrollment or desktop history", { enrollment: undefined, desktopHistory: undefined }],
  ["no enrollment despite desktop history opt-in", { enrollment: undefined }],
  ["no desktop history", { desktopHistory: undefined }],
  ["no latest feature history entry", { featureHistory: [{ sequence: older.sequence, modules }], desktopHistory: [
    withoutBuild, previousBuild, { sequence: older.sequence, build: null },
  ] }],
];

for (const [name, change] of missingEvidence) {
  test(`${name} cannot produce a comparison`, async t => {
    assert.equal(await compareDetail(t, { ...detail, ...change }), null);
  });
}

test("inventory rejects unrequested desktop history", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json({ ...request, device: detail }));
  assert.deepEqual(await inventory.getDevice(detail.id, request), unavailable);
  const [, init] = fetch.mock.calls[0].arguments;
  assert.ok(init);
  assert.equal(new Headers(init.headers).get("X-Rete-Desktop-History"), null);
});

const malformedHistory: readonly [string, readonly DesktopHistoryEntry[]][] = [
  ["forged build sequence", [withoutBuild, { ...previousBuild, sequence: older.sequence }, olderBuild]],
  ["forged build version", [withoutBuild, { ...previousBuild, build: { ...build, version: "1.2.4" } }, olderBuild]],
  ["mixed build and feature evidence", [{ sequence: latest.sequence, build }, previousBuild, olderBuild]],
];

for (const [name, desktopHistory] of malformedHistory) {
  test(`inventory rejects ${name}`, async t => {
    mockDetail(t, { ...detail, desktopHistory });
    assert.deepEqual(await inventory.getDevice(detail.id, desktopRequest), unavailable);
  });
}

const inconsistentEvidence: readonly [string, Partial<DeviceRecord>][] = [
  ["unrecognized observed profile", { profile: observed("unknown") }],
  ["stale profile timestamp", { profile: observed("full", previous.receivedAt) }],
  ["capability status disagrees with history", {
    capabilities: featureEvidence("full", { ...modules, terminal: "not-included" }).capabilities,
  }],
  ["capability availability disagrees with history", {
    capabilities: detail.capabilities.map(capability => capability.id === "terminal"
      ? { ...capability, available: observed(false) } : capability),
  }],
  ["capability timestamp disagrees with latest receipt", {
    capabilities: detail.capabilities.map(capability => capability.id === "terminal"
      ? { ...capability, available: observed(true, previous.receivedAt) } : capability),
  }],
  ["controller reports a host status", featureEvidence("controller", { ...modules, "core.host": "available" })],
  ["full reports a host as not applicable", featureEvidence("full", { ...modules, "core.host": "not-applicable" })],
  ["agent reports a host as not applicable", featureEvidence("agent", { ...modules, "core.host": "not-applicable" })],
];

for (const [name, change] of inconsistentEvidence) {
  test(`${name} suppresses all comparison rows and warnings`, async t => {
    const result = await compareDetail(t, { ...detail, ...change });
    assert.ok(result);
    assert.equal(result.reason, "inconsistent");
    assert.equal(result.cell, null);
    assert.equal(result.previous, null);
    assert.equal(result.previousProfile, null);
    assert.deepEqual(result.rows, []);
  });
}

for (const host of ["omitted", "not-applicable"] as const) {
  test(`controller host ${host} is valid and never warns`, async t => {
    const controllerModules = { terminal: "available", "clipboard.text-image": "policy-blocked" } as const;
    const evidence = featureEvidence("controller", host === "omitted"
      ? controllerModules : { ...controllerModules, "core.host": host });
    const prior = { ...previousBuild, build: { ...build, profile: "controller" } } as const;
    const result = await compareDetail(t, { ...detail, ...evidence, desktopHistory: [withoutBuild, prior, olderBuild] });
    assert.ok(result);
    assert.equal(result.reason, null);
    assert.equal(result.cell, "controller-linux");
    assert.deepEqual(result.rows.find(row => row.id === "core.host"), {
      id: "core.host", roles: [], status: host === "omitted" ? null : host, mismatch: false,
    });
  });
}
