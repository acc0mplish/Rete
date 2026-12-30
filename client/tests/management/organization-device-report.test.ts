import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectDeviceSnapshot, type DeviceCommand } from "../../management/scopedDevices/model.ts";
import type { DeviceReport } from "../../management/scopedDevices/report.ts";
import type { ManagementSession } from "../../src/components/management/contracts.ts";

const checkedAt = Date.parse("2026-12-30T00:00:00.000Z");
const now = checkedAt + 60_000;
const session: ManagementSession = {
  organization: { id: "org-1", label: "Synthetic Org" },
  principal: { id: "admin-1", label: "Synthetic Admin", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "rev-1",
  syncedAt: new Date(checkedAt).toISOString(),
  scope: {
    sites: [{ id: "site-1", label: "Site One" }],
    groups: [{ id: "group-1", label: "Group One", siteId: "site-1" }],
    os: [],
  },
};
const alpha = { id: "alpha", name: "Synthetic Alpha", siteId: "site-1", groupId: "group-1" };
const beta = { ...alpha, id: "beta", name: "Synthetic Beta" };
const normal = {
  state: "normal", os: "linux", version: "1.2.3-rc.0+build.001", lastReportAt: session.syncedAt,
} as const satisfies DeviceReport;
const never = { state: "never-reported", os: null, version: null, lastReportAt: null } as const satisfies DeviceReport;
const reportedAlpha = { ...alpha, report: normal };
const reportedBeta = { ...beta, report: never };
const list = { action: "list", query: "synthetic" } as const;
const detail = { action: "detail", id: alpha.id } as const;
const exportCommand = { action: "export" } as const;

function snapshot(rows: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    organizationId: session.organization.id, principalId: session.principal.id,
    scopeRevision: session.scopeRevision, checkedAt, directorySyncedAt: checkedAt,
    canExport: true, rows, ...overrides,
  };
}

function read(rows: unknown[], command: DeviceCommand = list) {
  return inspectDeviceSnapshot(snapshot(rows), session, command, now);
}

test("keeps legacy rows at exactly four fields for list, detail, and export", () => {
  for (const command of [list, detail, exportCommand]) {
    const result = read([alpha], command);
    assert.equal(result.status, "ready");
    assert.deepEqual(result.snapshot.rows, [alpha]);
    assert.deepEqual(Reflect.ownKeys(result.snapshot.rows[0]), ["id", "name", "siteId", "groupId"]);
  }
  assert.equal(read([]).status, "ready");
  assert.equal(read([], exportCommand).status, "ready");
  assert.deepEqual(read([], detail), { status: "invalid" });
});

test("accepts status list and detail with exact frozen report copies", () => {
  const reports = [
    normal,
    { ...normal, state: "delayed", os: "windows" },
    { ...normal, state: "long-unreported", os: "macos", version: `1.2.3+${"a".repeat(122)}` },
    never, { ...never, state: "suspended" }, { ...never, state: "unavailable" },
  ] as const satisfies readonly DeviceReport[];
  for (const report of reports) {
    const row = { ...alpha, report };
    for (const [command, rows] of [[list, [row, reportedBeta]], [detail, [row]]] as const) {
      const result = read([...rows], command);
      assert.equal(result.status, "ready");
      assert.deepEqual(result.snapshot.rows, rows);
      const parsed = result.snapshot.rows[0];
      assert.ok(parsed.report);
      assert.notEqual(parsed.report, report);
      assert.ok(Object.isFrozen(parsed) && Object.isFrozen(parsed.report));
      assert.deepEqual(Reflect.ownKeys(parsed.report), ["state", "os", "version", "lastReportAt"]);
    }
  }
});

test("rejects mixed shapes and any report in an export", () => {
  for (const rows of [[reportedAlpha, beta], [alpha, reportedBeta], [{ ...alpha, report: undefined }]]) {
    assert.deepEqual(read(rows), { status: "invalid" });
  }
  assert.deepEqual(read([reportedAlpha, reportedBeta], exportCommand), { status: "invalid" });
});

test("rejects extra, inherited, hidden, and accessor data without invoking getters", () => {
  let reads = 0;
  const getter = { enumerable: true, get: () => { reads++; return normal; } };
  const reports = [
    null, undefined, [], {},
    { state: normal.state, os: normal.os, version: normal.version },
    { ...normal, fingerprint: "private" }, { ...normal, [Symbol()]: "private" },
    Object.create(normal), Object.defineProperty({ ...normal }, "private", { value: 1 }),
    Object.defineProperty({ ...normal }, "os", { enumerable: false }),
    Object.defineProperty({ ...normal }, "state", getter),
  ];
  const rows = [
    ...reports.map(report => ({ ...alpha, report })),
    { ...reportedAlpha, fingerprint: "private" }, { ...reportedAlpha, [Symbol()]: "private" },
    Object.defineProperty({ ...reportedAlpha }, "report", { enumerable: false }),
    Object.defineProperty({ ...alpha }, "report", getter),
    Object.assign(Object.create({ report: normal }), alpha),
  ];
  for (const row of rows) assert.deepEqual(read([row]), { status: "invalid" });
  assert.equal(reads, 0);
});

test("rejects invalid states, operating systems, SemVer, and report timestamps", () => {
  const overrides = [
    { state: "online" }, { state: "pending" }, { state: null }, { os: "Linux" },
    ...[null, "v1.2.3", "01.2.3", "1.2.3-01", "1.2.3+abc..def", "1.2.3 ",
      "1.2.3\n", `1.2.3+${"a".repeat(123)}`].map(version => ({ version })),
    ...[null, checkedAt, "2026-12-30T00:00:00Z", "2026-12-30T00:00:00.000+00:00",
      "2026-02-30T00:00:00.000Z", new Date(checkedAt + 1).toISOString()].map(lastReportAt => ({ lastReportAt })),
    { os: null, version: null, lastReportAt: null },
  ];
  for (const override of overrides) {
    assert.deepEqual(read([{ ...alpha, report: { ...normal, ...override } }]), { status: "invalid" });
  }
  for (const state of ["never-reported", "suspended", "unavailable"]) {
    for (const key of ["os", "version", "lastReportAt"] as const) {
      assert.deepEqual(read([{ ...alpha, report: { ...never, state, [key]: normal[key] } }]), { status: "invalid" });
    }
  }
});

test("status rows retain scope, command, identity, and freshness checks", () => {
  for (const row of [{ ...reportedAlpha, siteId: "other" }, { ...reportedAlpha, groupId: "other" }]) {
    assert.deepEqual(read([row]), { status: "invalid" });
  }
  assert.deepEqual(read([reportedBeta], detail), { status: "invalid" });
  assert.deepEqual(read([reportedAlpha, reportedAlpha]), { status: "invalid" });
  assert.deepEqual(read([reportedAlpha], { action: "list", query: "beta" }), { status: "invalid" });
  for (const overrides of [{ organizationId: "other" }, { principalId: "other" }, { scopeRevision: "other" }]) {
    assert.deepEqual(inspectDeviceSnapshot(snapshot([reportedAlpha], overrides), session, list, now), { status: "invalid" });
  }
  for (const current of [
    { ...session, principal: { ...session.principal, role: "viewer" as const } },
    { ...session, permissions: { ...session.permissions, organization: false } },
    { ...session, permissions: { ...session.permissions, clients: false } },
  ]) {
    assert.deepEqual(inspectDeviceSnapshot(snapshot([reportedAlpha]), current, list, now), { status: "invalid" });
  }
  assert.deepEqual(inspectDeviceSnapshot(snapshot([reportedAlpha]), session, detail, checkedAt + 300_001), { status: "expired" });
});
