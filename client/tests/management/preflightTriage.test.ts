import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, BulkPreflightStatus, PlatformPreflight } from "../../src/components/management/contracts.ts";
import { checkReasons, filterPreflight, type CheckReason } from "../../src/components/management/preflightTriage.ts";

const common = {
  arch: "x64",
  requiredMiB: 256,
  space: "enough",
  receivedAt: "2026-12-27T00:29:00.123Z",
} as const;

const windows = { ...common, install: "system", service: "running", tray: "running", session: "active" } as const;
const macos = { ...common, screen: "granted", input: "granted" } as const;
const linux = { ...common, session: "wayland", capture: "available", input: "available" } as const;

function device(
  preflight: PlatformPreflight | null,
  id = "PC-1",
  status: BulkPreflightStatus = preflight?.space ?? "missing",
): BulkPreflightItem {
  return { id, generation: 1, os: "unknown", status, preflight };
}

test("reports evidence alone for every missing preflight status", () => {
  const statuses = ["suspended", "outage", "never", "stale", "missing"] as const;
  for (const status of statuses) {
    assert.deepEqual(checkReasons(device(null, "PC-1", status)), ["evidence"], status);
  }
});

test("classifies each OS blocker independently of the device OS label", () => {
  const cases: readonly [string, PlatformPreflight, CheckReason][] = [
    ["service stopped", { ...windows, service: "stopped" }, "windows"],
    ["service missing", { ...windows, service: "missing" }, "windows"],
    ["tray stopped", { ...windows, tray: "stopped" }, "windows"],
    ["session signed out", { ...windows, session: "signed-out" }, "windows"],
    ["screen denied", { ...macos, screen: "denied" }, "macos"],
    ["screen needs restart", { ...macos, screen: "restart-required" }, "macos"],
    ["input denied", { ...macos, input: "denied" }, "macos"],
    ["input needs restart", { ...macos, input: "restart-required" }, "macos"],
    ["headless session", { ...linux, session: "headless" }, "linux"],
    ["capture blocked", { ...linux, capture: "blocked" }, "linux"],
    ["capture needs approval", { ...linux, capture: "approval-required" }, "linux"],
    ["input blocked", { ...linux, input: "blocked" }, "linux"],
    ["input needs approval", { ...linux, input: "approval-required" }, "linux"],
  ];
  for (const [label, preflight, reason] of cases) {
    assert.deepEqual(checkReasons(device(preflight)), [reason], label);
  }
});

test("reports unknown for each diagnostic field in isolation", () => {
  const cases: readonly [string, PlatformPreflight][] = [
    ["space", { ...windows, space: "unknown" }],
    ["Windows install", { ...windows, install: "unknown" }],
    ["Windows service", { ...windows, service: "unknown" }],
    ["Windows tray", { ...windows, tray: "unknown" }],
    ["Windows session", { ...windows, session: "unknown" }],
    ["macOS screen", { ...macos, screen: "unknown" }],
    ["macOS input", { ...macos, input: "unknown" }],
    ["Linux session", { ...linux, session: "unknown" }],
    ["Linux capture", { ...linux, capture: "unknown" }],
    ["Linux input", { ...linux, input: "unknown" }],
  ];
  for (const [label, preflight] of cases) {
    assert.deepEqual(checkReasons(device(preflight)), ["unknown"], label);
  }
});

test("keeps healthy diagnostics clear, including user installs, Wayland and arch other", () => {
  const healthy: readonly PlatformPreflight[] = [
    windows,
    { ...windows, install: "user" },
    { ...windows, service: "not-applicable" },
    { ...windows, install: "user", service: "not-applicable" },
    macos,
    linux,
    { ...linux, arch: "other" },
  ];
  for (const preflight of healthy) {
    assert.deepEqual(checkReasons(device(preflight)), [], JSON.stringify(preflight));
  }
});

test("orders space, OS and unknown reasons and reports each reason once", () => {
  assert.deepEqual(checkReasons(device({ ...windows, space: "insufficient" })), ["space"]);
  assert.deepEqual(checkReasons(device({
    ...windows, space: "insufficient", install: "unknown", service: "stopped", tray: "stopped", session: "unknown",
  })), ["space", "windows", "unknown"]);
  assert.deepEqual(checkReasons(device({
    ...macos, space: "unknown", screen: "restart-required", input: "denied",
  })), ["macos", "unknown"]);
  assert.deepEqual(checkReasons(device({
    ...linux, space: "insufficient", session: "headless", capture: "approval-required", input: "blocked",
  })), ["space", "linux"]);
});

test("intersects status, reason and trimmed ASCII case-insensitive ID substring in selection order", () => {
  const blocked = Object.freeze({ ...windows, service: "stopped" } as const);
  const first = Object.freeze(device(blocked, "WEST-PC-9"));
  const second = Object.freeze(device(blocked, "east-pc-1"));
  const wrongStatus = Object.freeze(device({ ...blocked, space: "insufficient" }, "east-pc-2"));
  const wrongReason = Object.freeze(device(windows, "east-pc-3"));
  const wrongId = Object.freeze(device(blocked, "east-laptop"));
  const items = Object.freeze([first, wrongStatus, wrongReason, wrongId, second]);

  const filtered = filterPreflight(items, "enough", "windows", "  pC- ");
  assert.deepEqual(filtered, [first, second]);
  assert.equal(filtered[0], first);
  assert.equal(filtered[1], second);
  assert.deepEqual(filterPreflight(items, "all", "windows", "pc-"), [first, wrongStatus, second]);
  assert.deepEqual(filterPreflight(items, "enough", "all", "pc-"), [first, wrongReason, second]);
  assert.deepEqual(filterPreflight(items, "enough", "windows", " \t "), [first, wrongId, second]);
  assert.deepEqual(filterPreflight(items, "enough", "linux", "pc-"), []);
  assert.deepEqual(filterPreflight(items, "all", "all", ""), items);
  assert.deepEqual(items.map(item => item.id), ["WEST-PC-9", "east-pc-2", "east-pc-3", "east-laptop", "east-pc-1"]);
});

test("search matches device ID only and folds ASCII letters only", () => {
  const ascii: BulkPreflightItem = { ...device(windows, "station-K"), os: "windows" };
  const kelvin = device(windows, "station-K");
  const items = [ascii, kelvin];
  assert.deepEqual(filterPreflight(items, "all", "all", "-k"), [ascii]);
  assert.deepEqual(filterPreflight(items, "all", "all", "-K"), [kelvin]);
  assert.deepEqual(filterPreflight(items, "all", "all", "windows"), []);
});
