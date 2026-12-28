import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compareFeatures } from "../../src/components/management/featureComparison.ts";
import type {
  DesktopBuild, DeviceRecord, FeatureHistoryEntry, FeatureId, RecentReport, ReportedFeatureStatus,
} from "../../src/components/management/contracts.ts";

const features = ["terminal", "clipboard.text-image", "core.host"] as const satisfies readonly FeatureId[];
const statuses = [
  "available", "not-included", "policy-blocked", "permission-required", null,
] as const satisfies readonly (ReportedFeatureStatus | null)[];
const platforms = { Windows: "windows", Macos: "macos", Linux: "linux" } as const;
type Build = Omit<DesktopBuild, "receivedAt">;
type Modules = FeatureHistoryEntry["modules"];

const baseline: Build = {
  schemaVersion: 1, os: "linux", version: "1.2.3+synthetic", profile: "full",
  terminalExcluded: false, microphoneExcluded: false,
};
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;

function fixture(build: Build = baseline, modules: Modules = { terminal: "available" }): DeviceRecord {
  const { os, version, profile } = build;
  const latest: RecentReport = { sequence: 8, os, version, receivedAt: "2026-12-28T00:08:00.000Z" };
  const previous = { ...latest, sequence: 7, receivedAt: "2026-12-28T00:07:00.000Z" };
  const older = { ...latest, sequence: 6, receivedAt: "2026-12-28T00:06:00.000Z" };
  return {
    id: "synthetic-pc", name: "합성 기기", alias: null, site: { id: "synthetic-site", label: "합성 사업장" },
    group: null, owner: null, os, version, lastReportAt: latest.receivedAt,
    reportState: "normal", collectionOutage: null,
    profile: { kind: "observed", value: profile, observedAt: latest.receivedAt },
    capabilities: Object.entries(modules).map(([id, reportedStatus]) => ({
      id, label: id, reportedStatus,
      available: { kind: "observed", value: reportedStatus === "available", observedAt: latest.receivedAt },
    })),
    lastError: missing, history: missing, enrollment: { generation: 2, events: [] },
    recentReports: [latest, previous, older],
    desktopHistory: [
      { sequence: latest.sequence, build: null },
      { sequence: previous.sequence, build },
      { sequence: older.sequence, build },
    ],
    featureHistory: [{ sequence: latest.sequence, modules }],
  };
}

interface MatrixCell {
  id: string;
  group: string;
  stage: string;
  profile: Build["profile"];
  platforms: (keyof typeof platforms)[];
  exclusion: string | null;
  build_definition?: { cargo_workspace: string };
  expected_units: [module: string, role: string][];
}

const matrix: { cells: MatrixCell[] } = JSON.parse(readFileSync(
  new URL("../../../crates/rete-module/seeds/profile_matrix.json", import.meta.url), "utf8",
));
const cells = matrix.cells.filter(cell =>
  cell.group === "build" && cell.stage === "M2" && cell.build_definition?.cargo_workspace === "client/src-tauri"
);

test("loads all 15 distinct desktop M2 cells", () => {
  assert.equal(cells.length, 15);
  assert.equal(new Set(cells.map(cell => cell.id)).size, 15);
});

for (const cell of cells) {
  test(`compares latest feature statuses against ${cell.id}`, () => {
    assert.equal(cell.platforms.length, 1);
    const os = platforms[cell.platforms[0]];
    assert.ok(os);
    const build: Build = {
      ...baseline, os, profile: cell.profile,
      terminalExcluded: cell.exclusion === "test-no-terminal",
      microphoneExcluded: cell.exclusion === "test-no-mic",
    };
    for (const status of statuses) {
      const hostStatus = build.profile === "controller"
        ? (status === null ? null : "not-applicable")
        : status;
      const expectedStatuses = {
        terminal: status, "clipboard.text-image": status ?? "permission-required", "core.host": hostStatus,
      };
      const modules = Object.fromEntries(Object.entries(expectedStatuses).filter(([, value]) => value !== null));
      const device = fixture(build, modules);
      assert.deepEqual(compareFeatures(device), {
        reason: null, cell: cell.id, previous: device.recentReports?.[1],
        previousProfile: cell.profile, currentProfile: cell.profile,
        rows: features.map(id => {
          const roles = cell.expected_units.filter(([module]) => module === id).map(([, role]) => role);
          const current = expectedStatuses[id];
          return {
            id, roles, status: current,
            mismatch: roles.length === 0 ? current === "available" : current === "not-included",
          };
        }),
      }, status ?? "omitted modules");
    }
  });
}

test("controller host omission preserves comparison of the reported modules", () => {
  const device = fixture({ ...baseline, profile: "controller" }, { terminal: "not-included" });
  assert.deepEqual(compareFeatures(device), {
    reason: null, cell: "controller-linux", previous: device.recentReports?.[1],
    previousProfile: "controller", currentProfile: "controller",
    rows: [
      { id: "terminal", roles: ["Controller"], status: "not-included", mismatch: true },
      { id: "clipboard.text-image", roles: ["Controller"], status: null, mismatch: false },
      { id: "core.host", roles: [], status: null, mismatch: false },
    ],
  });
});

test("unsupported exclusions preserve statuses with unknown roles and no warnings", () => {
  for (const profile of ["full", "controller", "agent"] as const) {
    for (const [terminalExcluded, microphoneExcluded] of [[true, false], [false, true], [true, true]] as const) {
      if (profile === "full" && terminalExcluded !== microphoneExcluded) continue;
      const device = fixture({ ...baseline, profile, terminalExcluded, microphoneExcluded }, {
        terminal: "not-included", "clipboard.text-image": "available",
      });
      assert.deepEqual(compareFeatures(device), {
        reason: null, cell: null, previous: device.recentReports?.[1],
        previousProfile: profile, currentProfile: profile,
        rows: [
          { id: "terminal", roles: null, status: "not-included", mismatch: false },
          { id: "clipboard.text-image", roles: null, status: "available", mismatch: false },
          { id: "core.host", roles: null, status: null, mismatch: false },
        ],
      }, `${profile}: ${terminalExcluded}, ${microphoneExcluded}`);
    }
  }
});

test("requires administrator and latest feature evidence without current build evidence", () => {
  const device = fixture();
  for (const overrides of [
    { enrollment: undefined }, { desktopHistory: undefined }, { recentReports: [] },
    { profile: missing }, { featureHistory: device.featureHistory?.slice(1) },
    { desktopBuild: { ...baseline, receivedAt: device.lastReportAt! } },
    { frontendBuild: { profile: "full", terminal: true, clipboard: true, receivedAt: device.lastReportAt! } },
  ] satisfies Partial<DeviceRecord>[]) {
    assert.equal(compareFeatures({ ...device, ...overrides }), null);
  }
});

test("changed profile retains report identity but suppresses roles and warnings", () => {
  const device = fixture(baseline, { terminal: "not-included" });
  const [latestEntry, previousEntry, olderEntry] = device.desktopHistory!;
  assert.deepEqual(compareFeatures({
    ...device,
    desktopHistory: [latestEntry, { ...previousEntry, build: { ...baseline, profile: "agent" } }, olderEntry],
  }), {
    reason: "profile", cell: null, previous: device.recentReports?.[1],
    previousProfile: "agent", currentProfile: "full", rows: [],
  });
});

const device = fixture();
const [latest, previous, older] = device.recentReports!;
const [latestEntry, previousEntry, olderEntry] = device.desktopHistory!;
const [terminal] = device.capabilities;
const [latestFeatures] = device.featureHistory!;

const unavailableCases: readonly [string, string, Partial<DeviceRecord>][] = [
  ["new binding without a previous report", "missing", { recentReports: [latest], desktopHistory: [latestEntry] }],
  ["immediate report without a build", "missing", { desktopHistory: [latestEntry, { ...previousEntry, build: null }, olderEntry] }],
  ["build sequence bound to another report", "missing", { desktopHistory: [latestEntry, olderEntry, previousEntry] }],
  ["nonadjacent report sequence", "gap", { recentReports: [latest, older], desktopHistory: [latestEntry, olderEntry] }],
  ["receipt clock rollback", "clock", { recentReports: [latest, { ...previous, receivedAt: "2026-12-28T00:09:00.000Z" }, older] }],
  ["invalid previous receipt time", "clock", { recentReports: [latest, { ...previous, receivedAt: "invalid" }, older] }],
  ["different previous OS", "changed", {
    recentReports: [latest, { ...previous, os: "windows" }, older],
    desktopHistory: [latestEntry, { ...previousEntry, build: { ...baseline, os: "windows" } }, olderEntry],
  }],
  ["different previous version metadata", "changed", {
    recentReports: [latest, { ...previous, version: "1.2.3+other" }, older],
    desktopHistory: [latestEntry, { ...previousEntry, build: { ...baseline, version: "1.2.3+other" } }, olderEntry],
  }],
  ["previous build OS disagrees with its report", "changed", {
    desktopHistory: [latestEntry, { ...previousEntry, build: { ...baseline, os: "windows" } }, olderEntry],
  }],
  ["previous build version disagrees with its report", "changed", {
    desktopHistory: [latestEntry, { ...previousEntry, build: { ...baseline, version: "1.2.3+other" } }, olderEntry],
  }],
  ["capability status disagrees with latest history", "inconsistent", {
    capabilities: [{ ...terminal, reportedStatus: "not-included" }],
  }],
  ["latest history module lacks a capability", "inconsistent", { capabilities: [] }],
  ["capability lacks a latest history module", "inconsistent", {
    featureHistory: [{ ...latestFeatures, modules: {} }],
  }],
  ["capability availability contradicts the reported status", "inconsistent", {
    capabilities: [{ ...terminal, available: { kind: "observed", value: false, observedAt: latest.receivedAt } }],
  }],
  ["capability observation belongs to another report", "inconsistent", {
    capabilities: [{ ...terminal, available: { kind: "observed", value: true, observedAt: previous.receivedAt } }],
  }],
  ["profile observation belongs to another report", "inconsistent", {
    profile: { kind: "observed", value: "full", observedAt: previous.receivedAt },
  }],
  ["profile received from an unsupported profile", "inconsistent", {
    profile: { kind: "observed", value: "unknown-profile", observedAt: latest.receivedAt },
  }],
  ["device receipt disagrees with latest report", "inconsistent", { lastReportAt: previous.receivedAt }],
  ["device OS disagrees with latest report", "inconsistent", { os: "windows" }],
  ["device version disagrees with latest report", "inconsistent", { version: "1.2.3+other" }],
  ["latest desktop history includes a build alongside feature history", "inconsistent", {
    desktopHistory: [{ ...latestEntry, build: baseline }, previousEntry, olderEntry],
  }],
];

for (const [name, reason, overrides] of unavailableCases) {
  test(`${name} suppresses comparison evidence`, () => {
    const input = { ...device, ...overrides };
    assert.deepEqual(compareFeatures(input), {
      reason, cell: null, previous: null, previousProfile: null,
      currentProfile: input.profile.kind === "observed" ? input.profile.value : null, rows: [],
    });
  });
}

for (const profile of ["controller", "full", "agent"] as const) {
  const invalidHostStatuses = profile === "controller"
    ? ["available", "not-included", "policy-blocked", "permission-required"] as const
    : ["not-applicable"] as const;
  for (const status of invalidHostStatuses) {
    test(`${profile} rejects core.host ${status} even when both feature sources agree`, () => {
      const input = fixture({ ...baseline, profile }, { terminal: "not-included", "core.host": status });
      assert.deepEqual(compareFeatures(input), {
        reason: "inconsistent", cell: null, previous: null, previousProfile: null,
        currentProfile: profile, rows: [],
      });
    });
  }
}
