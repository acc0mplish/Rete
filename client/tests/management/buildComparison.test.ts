import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compareBuild } from "../../src/components/management/buildComparison.ts";
import type {
  DesktopBuild, DeviceRecord, FeatureId, RecentReport, ReportedFeatureStatus,
} from "../../src/components/management/contracts.ts";

const features = ["terminal", "clipboard.text-image", "core.host"] as const satisfies readonly FeatureId[];
const statuses = [
  "available", "not-included", "policy-blocked", "permission-required", "not-applicable", null,
] as const satisfies readonly (ReportedFeatureStatus | null)[];

const latest: RecentReport = {
  sequence: 8, receivedAt: "2026-12-28T00:08:00.000Z", os: "linux", version: "1.2.3+build",
};
const previous: RecentReport = { ...latest, sequence: 7, receivedAt: "2026-12-28T00:07:00.000Z" };
const older: RecentReport = { ...latest, sequence: 6, receivedAt: "2026-12-28T00:06:00.000Z" };
const desktopBuild: DesktopBuild = {
  schemaVersion: 1, os: latest.os, version: latest.version, receivedAt: latest.receivedAt,
  profile: "full", terminalExcluded: false, microphoneExcluded: false,
};
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "pc_1", name: "업무용 기기", alias: null, site: { id: "site-1", label: "서울" },
  group: null, owner: null, os: latest.os, version: latest.version, lastReportAt: latest.receivedAt,
  reportState: "normal", collectionOutage: null, profile: missing, capabilities: [],
  lastError: missing, history: missing, desktopBuild, enrollment: { generation: 2, events: [] },
  recentReports: [latest, previous, older],
  featureHistory: [{ sequence: previous.sequence, modules: { terminal: "available" } }],
};

interface MatrixCell {
  id: string;
  group: string;
  stage: string;
  profile: DesktopBuild["profile"];
  platforms: string[];
  exclusion: string | null;
  build_definition?: { cargo_workspace: string };
  expected_units: [module: string, role: string][];
}

const matrix: { cells: MatrixCell[] } = JSON.parse(readFileSync(
  new URL("../../../crates/rete-module/seeds/profile_matrix.json", import.meta.url), "utf8",
));
const cells = matrix.cells.filter((cell) =>
  cell.group === "build" && cell.stage === "M2" && cell.build_definition?.cargo_workspace === "client/src-tauri"
);
const platforms = { Windows: "windows", Macos: "macos", Linux: "linux" } as const;

test("the M2 desktop matrix has 15 distinct build cells", () => {
  assert.equal(cells.length, 15);
  assert.equal(new Set(cells.map((cell) => cell.id)).size, 15);
});

for (const cell of cells) {
  test(`projects matrix cell ${cell.id} in module and role order for every reported status`, () => {
    const os = platforms[cell.platforms[0] as keyof typeof platforms];
    assert.equal(cell.platforms.length, 1);
    assert.ok(os);
    const prior = { ...previous, os };
    for (const status of statuses) {
      const modules = status === null ? {} : Object.fromEntries(features.map((id) => [id, status]));
      assert.deepEqual(compareBuild({
        ...device,
        os,
        desktopBuild: {
          ...desktopBuild, os, profile: cell.profile,
          terminalExcluded: cell.exclusion === "test-no-terminal",
          microphoneExcluded: cell.exclusion === "test-no-mic",
        },
        recentReports: [{ ...latest, os }, prior],
        featureHistory: [{ sequence: prior.sequence, modules }],
      }), {
        cell: cell.id, previous: prior, reason: null,
        rows: features.map((id) => {
          const roles = cell.expected_units.filter(([module]) => module === id).map(([, role]) => role);
          return {
            id, roles, status,
            mismatch: roles.length === 0 ? status === "available" : status === "not-included",
          };
        }),
      }, status ?? "omitted modules");
    }
  });
}

test("unsupported exclusion combinations keep the report and leave every baseline unknown", () => {
  for (const profile of ["full", "controller", "agent"] as const) {
    for (const flags of [[true, false], [false, true], [true, true]] as const) {
      const [terminalExcluded, microphoneExcluded] = flags;
      if (profile === "full" && terminalExcluded !== microphoneExcluded) continue;
      assert.deepEqual(compareBuild({
        ...device,
        desktopBuild: { ...desktopBuild, profile, terminalExcluded, microphoneExcluded },
        featureHistory: [{ sequence: previous.sequence, modules: { terminal: "available", "core.host": "not-included" } }],
      }), {
        cell: null, previous, reason: null,
        rows: features.map((id) => ({
          id, roles: null, status: id === "terminal" ? "available" : id === "core.host" ? "not-included" : null,
          mismatch: false,
        })),
      }, `${profile}: ${flags}`);
    }
  }
});

test("requires desktop evidence, administrator enrollment and a latest accepted report", () => {
  for (const overrides of [
    { desktopBuild: undefined }, { enrollment: undefined }, { recentReports: undefined }, { recentReports: [] },
  ]) {
    assert.equal(compareBuild({ ...device, ...overrides }), null);
  }
});

const unavailableCases: readonly [string, string, Partial<DeviceRecord>][] = [
  ["no previous report", "missing", { recentReports: [latest] }],
  ["sequence gap", "gap", { recentReports: [latest, older] }],
  ["out-of-order input stays in server order", "gap", { recentReports: [previous, latest, older] }],
  ["reversed receipt times", "clock", { recentReports: [latest, { ...previous, receivedAt: "2026-12-28T00:09:00.000Z" }, older] }],
  ["invalid latest receipt time", "clock", { recentReports: [{ ...latest, receivedAt: "invalid" }, previous, older] }],
  ["invalid previous receipt time", "clock", { recentReports: [latest, { ...previous, receivedAt: "invalid" }, older] }],
  ["different OS", "changed", { recentReports: [latest, { ...previous, os: "windows" }, older] }],
  ["different version including build metadata", "changed", { recentReports: [latest, { ...previous, version: "1.2.3+other" }, older] }],
  ["previous sequence absent from the feature history", "missing", {}],
];

for (const [name, reason, overrides] of unavailableCases) {
  test(`${name} suppresses prior statuses without falling back to other reports`, () => {
    const comparison = compareBuild({
      ...device,
      featureHistory: [
        { sequence: latest.sequence, modules: { terminal: "not-included" } },
        { sequence: older.sequence, modules: { terminal: "available" } },
      ],
      ...overrides,
    });
    assert.ok(comparison);
    assert.equal(comparison.cell, "full-linux");
    assert.equal(comparison.reason, reason);
    assert.equal(comparison.previous, null);
    assert.deepEqual(comparison.rows.map(({ id, status, mismatch }) => ({ id, status, mismatch })),
      features.map((id) => ({ id, status: null, mismatch: false })));
  });
}

test("uses the immediate report's sequence and leaves an omitted module unknown", () => {
  const result = compareBuild({
    ...device,
    featureHistory: [
      { sequence: older.sequence, modules: { "clipboard.text-image": "available" } },
      { sequence: latest.sequence, modules: { terminal: "available" } },
      { sequence: previous.sequence, modules: { terminal: "not-included" } },
    ],
  });
  assert.ok(result);
  assert.equal(result.reason, null);
  assert.deepEqual(result.previous, previous);
  assert.deepEqual(result.rows.map(({ status, mismatch }) => ({ status, mismatch })), [
    { status: "not-included", mismatch: true },
    { status: null, mismatch: false },
    { status: null, mismatch: false },
  ]);
});

test("a newer binding's first report cannot use enrollment history as a previous report", () => {
  const first = { ...latest, sequence: 1 };
  const result = compareBuild({
    ...device,
    recentReports: [first],
    featureHistory: [{ sequence: first.sequence, modules: { terminal: "available" } }],
    enrollment: {
      generation: 3,
      events: [
        { generation: 3, kind: "replaced", siteId: "site-1", recordedAt: previous.receivedAt },
        { generation: 2, kind: "registered", siteId: "site-1", recordedAt: older.receivedAt },
      ],
    },
  });
  assert.ok(result);
  assert.equal(result.reason, "missing");
  assert.equal(result.previous, null);
  assert.ok(result.rows.every(({ status, mismatch }) => status === null && !mismatch));
});
