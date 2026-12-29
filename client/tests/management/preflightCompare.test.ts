import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceRecord, Os, PlatformPreflight } from "../../src/components/management/contracts.ts";
import type { CheckSnapshot } from "../../src/components/management/preflightCompare.ts";
import * as preflightCompare from "../../src/components/management/preflightCompare.ts";
import { checkSnapshot, compareChecks } from "../../src/components/management/preflightCompare.ts";

const receivedAt = "2026-12-27T00:29:00.123Z";
const earlierAt = "2026-12-27T00:29:00.122Z";
const laterAt = "2026-12-27T00:29:00.124Z";
const id = "installation-124";
const version = "2.1.0";
const site = { id: "site-1", label: "서울 사업장" };
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const reportControl = { id, generation: 2, suspended: false, revision: "a".repeat(64), events: [] };
const common = { arch: "x64", requiredMiB: 256, space: "enough", receivedAt } as const;
const windows = { ...common, install: "system", service: "running", tray: "running", session: "active" } as const;
const macos = { ...common, screen: "granted", input: "granted" } as const;
const linux = { ...common, session: "wayland", capture: "available", input: "available" } as const;

function device(
  os: Os = "windows",
  preflight: PlatformPreflight = windows,
  sequence = 42,
  reportedVersion = version,
): DeviceRecord {
  return {
    id, name: "업무용 기기", alias: "현장 기기", owner: "운영팀", site, group: null,
    os, version: reportedVersion, lastReportAt: preflight.receivedAt, reportState: "normal",
    collectionOutage: null, reportControl,
    profile: missing, capabilities: [], lastError: missing, history: missing,
    recentReports: [{ sequence, receivedAt: preflight.receivedAt, os, version: reportedVersion }],
    preflight,
  };
}

function snapshot(record: DeviceRecord = device()) {
  const evidence = checkSnapshot(record);
  assert.ok(evidence);
  return evidence;
}

test("copies only comparison evidence and detaches preflight from the device", () => {
  const preflight = { ...windows };
  const baseline = snapshot(device("windows", preflight));
  assert.deepEqual(baseline, {
    id, siteId: site.id, generation: reportControl.generation, revision: reportControl.revision,
    sequence: 42, os: "windows", version, preflight: windows,
  });
  assert.notEqual(baseline.preflight, preflight);
  preflight.requiredMiB = 4096;
  assert.equal(baseline.preflight.requiredMiB, 256);
});

test("distinguishes duplicate reports from newer reports with identical checks", () => {
  const baseline = snapshot();
  assert.deepEqual(compareChecks(baseline, snapshot()), { kind: "waiting", changes: [] });
  for (const at of [receivedAt, laterAt]) {
    const current = snapshot(device("windows", { ...windows, receivedAt: at }, 43, "2.2.0"));
    assert.deepEqual(compareChecks(baseline, current), { kind: "same", changes: [] }, at);
  }
});

test("classifies invalidation reasons without changing the compareChecks result", () => {
  assert.ok("checkInvalidation" in preflightCompare, "checkInvalidation export is missing");
  const { checkInvalidation } = preflightCompare;
  assert.ok(typeof checkInvalidation === "function", "checkInvalidation must be a function");
  const baseline = snapshot();
  const unknownPlatform = { ...baseline, os: "unknown" } as const;
  const earlierPreflight = { ...windows, receivedAt: earlierAt };
  const cases: readonly [string, CheckSnapshot, CheckSnapshot | null, string][] = [
    ["missing evidence", baseline, null, "missing"],
    ["installation", baseline, { ...baseline, id: "installation-125" }, "binding"],
    ["site", baseline, { ...baseline, siteId: "site-2" }, "binding"],
    ["generation", baseline, { ...baseline, generation: 3 }, "binding"],
    ["revision", baseline, { ...baseline, revision: "b".repeat(64) }, "binding"],
    ["changed OS", baseline, snapshot(device("macos", macos, 43)), "platform"],
    ["unknown current OS", baseline, unknownPlatform, "platform"],
    ["unknown baseline OS", unknownPlatform, baseline, "platform"],
    ["both OS values unknown", unknownPlatform, unknownPlatform, "platform"],
    ["lower sequence", baseline, snapshot(device("windows", { ...windows, receivedAt: laterAt }, 41)), "sequence"],
    ["earlier receipt with newer sequence", baseline, snapshot(device("windows", earlierPreflight, 43)), "clock"],
    ["duplicate sequence with later receipt", baseline, snapshot(device("windows", { ...windows, receivedAt: laterAt })), "conflict"],
    ["duplicate sequence with changed check", baseline, snapshot(device("windows", { ...windows, service: "stopped" })), "conflict"],
    ["duplicate sequence with changed version", baseline, snapshot(device("windows", windows, 42, "2.2.0")), "conflict"],
    ["missing before platform", unknownPlatform, null, "missing"],
    ["binding before platform", baseline, { ...unknownPlatform, siteId: "site-2" }, "binding"],
    ["platform before sequence", baseline, snapshot(device("macos", macos, 41)), "platform"],
    ["sequence before clock", baseline, snapshot(device("windows", earlierPreflight, 41)), "sequence"],
    ["clock before duplicate conflict", baseline, snapshot(device("windows", earlierPreflight)), "clock"],
  ];
  for (const [label, base, current, reason] of cases) {
    assert.equal(checkInvalidation(base, current), reason, label);
    assert.deepEqual(compareChecks(base, current), { kind: "invalid", changes: [] }, label);
  }
});

test("returns no invalidation for waiting, same or changed comparisons", () => {
  assert.ok("checkInvalidation" in preflightCompare, "checkInvalidation export is missing");
  const { checkInvalidation } = preflightCompare;
  assert.ok(typeof checkInvalidation === "function", "checkInvalidation must be a function");
  const baseline = snapshot();
  const changed = snapshot(device("windows", { ...windows, requiredMiB: 512 }, 43));
  const cases = [
    [snapshot(), { kind: "waiting", changes: [] }],
    [snapshot(device("windows", { ...windows, receivedAt: laterAt }, 43, "2.2.0")), { kind: "same", changes: [] }],
    [changed, { kind: "changed", changes: [{ field: "requiredMiB", before: "256 MiB", after: "512 MiB" }] }],
  ] as const;
  for (const [current, expected] of cases) {
    assert.equal(checkInvalidation(baseline, current), null, expected.kind);
    assert.deepEqual(compareChecks(baseline, current), expected);
  }
});

test("rejects absent, stale, suspended or inconsistent report evidence", () => {
  const record = device();
  const report = { sequence: 42, receivedAt, os: "windows", version } as const;
  const cases: readonly [string, Partial<DeviceRecord>][] = [
    ["preflight", { preflight: undefined }],
    ["control", { reportControl: undefined }],
    ["recent history", { recentReports: undefined }],
    ["empty history", { recentReports: [] }],
    ["stale", { reportState: "delayed" }],
    ["outage", { collectionOutage: { site, lastConfirmedAt: receivedAt } }],
    ["suspended device", { reportSuspended: true }],
    ["suspended", { reportControl: { ...reportControl, suspended: true } }],
    ["control ID", { reportControl: { ...reportControl, id: "other" } }],
    ["control generation", { reportControl: { ...reportControl, generation: 0 } }],
    ["unsafe generation", { reportControl: { ...reportControl, generation: Number.MAX_SAFE_INTEGER + 1 } }],
    ["control revision", { reportControl: { ...reportControl, revision: "A".repeat(64) } }],
    ["enrollment generation", { enrollment: { generation: 3, events: [] } }],
    ["history time", { recentReports: [{ ...report, receivedAt: earlierAt }, report] }],
    ["history OS", { recentReports: [{ ...report, os: "linux" }] }],
    ["history version", { recentReports: [{ ...report, version: "2.0.0" }] }],
    ["preflight time", { preflight: { ...windows, receivedAt: laterAt } }],
    ["last report time", { lastReportAt: null }],
  ];
  for (const [label, overrides] of cases) {
    assert.equal(checkSnapshot({ ...record, ...overrides }), null, label);
  }
  for (const sequence of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(checkSnapshot({ ...record, recentReports: [{ ...report, sequence }] }), null, String(sequence));
  }
  assert.ok(checkSnapshot({ ...record, enrollment: { generation: 2, events: [] } }));
});

test("requires exact UTC timestamps with milliseconds", () => {
  for (const at of [
    "2026-12-27T00:29:00Z",
    "2026-12-27T09:29:00.123+09:00",
    "2026-02-30T00:29:00.123Z",
  ]) {
    assert.equal(checkSnapshot(device("windows", { ...windows, receivedAt: at })), null, at);
  }
});

test("enforces registry key sets, space limits and OS combinations", () => {
  const { tray: _tray, ...missingTray } = windows;
  const invalid: readonly [Os, unknown][] = [
    ["windows", missingTray],
    ["windows", { ...windows, extra: true }],
    ["windows", { ...windows, arch: "amd64" }],
    ["windows", { ...windows, install: "user" }],
    ["windows", { ...windows, service: "not-applicable" }],
    ["windows", { ...windows, install: "unknown" }],
    ["macos", { ...macos, screen: "available" }],
    ["linux", { ...linux, session: "x11", capture: "approval-required" }],
    ["linux", { ...linux, session: "headless", capture: "blocked" }],
    ["linux", { ...linux, session: "x11", input: "approval-required" }],
  ];
  for (const [os, preflight] of invalid) {
    assert.equal(checkSnapshot(device(os, preflight as PlatformPreflight)), null, JSON.stringify(preflight));
  }
  for (const requiredMiB of [0, -1, 1.5, 1048577, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(checkSnapshot(device("windows", { ...windows, requiredMiB })), null, String(requiredMiB));
  }
  for (const requiredMiB of [1, 1048576]) {
    assert.ok(checkSnapshot(device("windows", { ...windows, requiredMiB })));
  }
  assert.ok(checkSnapshot(device("windows", { ...windows, install: "unknown", service: "unknown" })));
  assert.ok(checkSnapshot(device("linux", { ...linux, capture: "approval-required" })));
});

test("returns ordered Windows changes with display values and excludes version and timestamps", () => {
  const current = snapshot(device("windows", {
    arch: "arm64", requiredMiB: 512, space: "insufficient", receivedAt: laterAt,
    install: "user", service: "not-applicable", tray: "stopped", session: "signed-out",
  }, 43, "2.2.0"));
  const result = compareChecks(snapshot(), current);
  assert.equal(result.kind, "changed");
  assert.deepEqual(result.changes.map(change => change.field), [
    "arch", "requiredMiB", "space", "install", "service", "tray", "session",
  ]);
  assert.match(result.changes[0].before, /x64/i);
  assert.match(result.changes[0].after, /arm64/i);
  assert.match(result.changes[1].before, /256\s*MiB/);
  assert.match(result.changes[1].after, /512\s*MiB/);
  assert.match(result.changes[2].before, /충족|충분/);
  assert.match(result.changes[2].after, /부족/);
  assert.match(result.changes[3].after, /사용자/);
  assert.match(result.changes[4].after, /해당\s*없/);
  assert.match(result.changes[5].after, /중지|정지/);
  assert.match(result.changes[6].after, /로그아웃|로그인.*없/);
});

test("returns macOS permission and Linux capability changes in platform order", () => {
  const macChanges = compareChecks(snapshot(device("macos", macos)), snapshot(device("macos", {
    ...macos, screen: "denied", input: "restart-required",
  }, 43)));
  assert.equal(macChanges.kind, "changed");
  assert.deepEqual(macChanges.changes.map(change => change.field), ["screen", "input"]);
  assert.match(macChanges.changes[0].before, /허용/);
  assert.match(macChanges.changes[0].after, /거부|허용.*(?:안|않)/);
  assert.match(macChanges.changes[1].after, /재실행|다시\s*실행/);

  const linuxChanges = compareChecks(snapshot(device("linux", linux)), snapshot(device("linux", {
    ...linux, session: "headless", capture: "blocked", input: "unknown",
  }, 43)));
  assert.equal(linuxChanges.kind, "changed");
  assert.deepEqual(linuxChanges.changes.map(change => change.field), ["session", "capture", "input"]);
  assert.match(linuxChanges.changes[0].before, /wayland/i);
  assert.match(linuxChanges.changes[0].after, /헤드리스|그래픽.*없/);
  assert.match(linuxChanges.changes[1].after, /차단/);
  assert.match(linuxChanges.changes[2].after, /미확인|알 수 없/);
});
