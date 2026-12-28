import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem } from "../../src/components/management/contracts.ts";
import { platformSignals, platformSignalsFor } from "../../src/components/management/platformSignals.ts";

const common = {
  arch: "x64", space: "enough", requiredMiB: 256, receivedAt: "2026-12-29T00:00:00.000Z",
} as const;
const windows = {
  ...common, install: "system", service: "running", tray: "running", session: "active",
} as const;
const linux = { ...common, session: "wayland", capture: "available", input: "available" } as const;
const macos = { ...common, screen: "denied", input: "denied" } as const;

function item(
  os: BulkPreflightItem["os"],
  preflight: BulkPreflightItem["preflight"],
  status: BulkPreflightItem["status"] = preflight?.space ?? "missing",
): BulkPreflightItem {
  return { id: "PC-1", generation: 1, os, status, preflight };
}

test("publishes the platform signals in filter order", () => {
  assert.deepEqual(platformSignals, [
    "userInstall", "service", "tray", "signedOut", "portalCapture", "portalInput", "blocked", "headless",
    "macScreenDenied", "macScreenRestart", "macScreenUnknown", "macInputDenied", "macInputRestart", "macInputUnknown",
  ]);
});

test("distinguishes Windows user installs from stopped or missing system services", () => {
  const user = { ...windows, install: "user", service: "not-applicable" } as const;
  assert.deepEqual(platformSignalsFor(item("windows", user)), ["userInstall"]);
  for (const service of ["stopped", "missing"] as const) {
    assert.deepEqual(platformSignalsFor(item("windows", { ...windows, service })), ["service"]);
    assert.deepEqual(platformSignalsFor(item("windows", { ...user, service })), []);
  }
  assert.deepEqual(platformSignalsFor(item("windows", { ...windows, service: "not-applicable" })), []);
  assert.deepEqual(platformSignalsFor(item("windows", { ...windows, install: "unknown", service: "unknown" })), []);
  assert.deepEqual(platformSignalsFor(item("windows", windows)), []);
});

test("classifies stopped tray and signed-out session independently and in order", () => {
  const stoppedTray = { ...windows, tray: "stopped" } as const;
  const signedOut = { ...windows, session: "signed-out" } as const;
  assert.deepEqual(platformSignalsFor(item("windows", stoppedTray)), ["tray"]);
  assert.deepEqual(platformSignalsFor(item("windows", signedOut)), ["signedOut"]);
  assert.deepEqual(platformSignalsFor(item("windows", {
    ...stoppedTray, session: "signed-out", service: "stopped",
  })), ["service", "tray", "signedOut"]);
  assert.deepEqual(platformSignalsFor(item("windows", {
    ...stoppedTray, session: "signed-out", install: "user", service: "not-applicable",
  })), ["userInstall", "tray", "signedOut"]);
});

test("distinguishes Wayland capture and input approval and emits blocked once", () => {
  const approval = "approval-required";
  assert.deepEqual(platformSignalsFor(item("linux", { ...linux, capture: approval })), ["portalCapture"]);
  assert.deepEqual(platformSignalsFor(item("linux", { ...linux, input: approval })), ["portalInput"]);
  assert.deepEqual(platformSignalsFor(item("linux", {
    ...linux, capture: approval, input: approval,
  })), ["portalCapture", "portalInput"]);
  assert.deepEqual(platformSignalsFor(item("linux", {
    ...linux, capture: "blocked", input: approval,
  })), ["portalInput", "blocked"]);
  assert.deepEqual(platformSignalsFor(item("linux", {
    ...linux, capture: approval, input: "blocked",
  })), ["portalCapture", "blocked"]);
  assert.deepEqual(platformSignalsFor(item("linux", {
    ...linux, capture: "blocked", input: "blocked",
  })), ["blocked"]);
});

test("distinguishes headless sessions and suppresses portal approval outside Wayland", () => {
  assert.deepEqual(platformSignalsFor(item("linux", { ...linux, session: "x11" })), []);
  assert.deepEqual(platformSignalsFor(item("linux", {
    ...linux, session: "x11", capture: "approval-required", input: "approval-required",
  })), []);
  assert.deepEqual(platformSignalsFor(item("linux", {
    ...linux, session: "headless", capture: "unknown", input: "unknown",
  })), ["headless"]);
});

test("classifies all macOS screen and input permission pairs in filter order", () => {
  const permissions = [
    ["granted", [], []],
    ["denied", ["macScreenDenied"], ["macInputDenied"]],
    ["restart-required", ["macScreenRestart"], ["macInputRestart"]],
    ["unknown", ["macScreenUnknown"], ["macInputUnknown"]],
  ] as const;
  for (const [screen, screenSignals] of permissions) {
    for (const [input, , inputSignals] of permissions) {
      assert.deepEqual(platformSignalsFor(item("macos", { ...macos, screen, input })),
        [...screenSignals, ...inputSignals], `screen=${screen}, input=${input}`);
    }
  }
});

test("rejects invalid or mismatched macOS reports", () => {
  for (const field of ["screen", "input"] as const) {
    const invalid = { ...macos, [field]: "available" } as BulkPreflightItem["preflight"];
    assert.deepEqual(platformSignalsFor(item("macos", invalid)), [], field);
  }
  const incomplete = { ...common, screen: "denied" } as BulkPreflightItem["preflight"];
  assert.deepEqual(platformSignalsFor(item("macos", incomplete)), []);
  const mixed = { ...macos, session: linux.session };
  assert.deepEqual(platformSignalsFor(item("macos", mixed)), []);
  assert.deepEqual(platformSignalsFor(item("macos", linux)), []);
  for (const os of ["windows", "linux", "unknown"] as const) {
    assert.deepEqual(platformSignalsFor(item(os, macos)), [], os);
  }
  for (const status of ["never", "missing", "stale", "suspended", "outage", "insufficient", "unknown"] as const) {
    assert.deepEqual(platformSignalsFor(item("macos", macos, status)), [], status);
  }
  assert.deepEqual(platformSignalsFor(item("macos", null, "enough")), []);
});

test("requires a current report whose platform and space status match", () => {
  const stopped = { ...windows, service: "stopped" } as const;
  for (const status of ["never", "missing", "stale", "suspended", "outage"] as const) {
    assert.deepEqual(platformSignalsFor(item("windows", null, status)), [], status);
    assert.deepEqual(platformSignalsFor(item("windows", stopped, status)), [], status);
  }
  assert.deepEqual(platformSignalsFor(item("windows", null, "enough")), []);
  assert.deepEqual(platformSignalsFor(item("windows", stopped, "insufficient")), []);
  for (const os of ["linux", "macos", "unknown"] as const) {
    assert.deepEqual(platformSignalsFor(item(os, stopped)), [], os);
  }

  const incomplete = {
    arch: common.arch, space: common.space, requiredMiB: common.requiredMiB, receivedAt: common.receivedAt,
    install: "system", service: "stopped", tray: "stopped",
  } as const;
  assert.deepEqual(platformSignalsFor(item("windows", incomplete as BulkPreflightItem["preflight"])), []);
});

test("replaces macOS permission signals when the same device reports again", () => {
  const initial = item("macos", macos);
  const changed = {
    ...initial, status: "insufficient",
    preflight: { ...macos, space: "insufficient", screen: "granted", input: "restart-required",
      receivedAt: "2026-12-29T00:01:00.000Z" },
  } as const;
  const cleared = {
    ...changed, preflight: { ...changed.preflight, input: "granted", receivedAt: "2026-12-29T00:02:00.000Z" },
  } as const;
  assert.deepEqual(platformSignalsFor(initial), ["macScreenDenied", "macInputDenied"]);
  assert.deepEqual(platformSignalsFor(changed), ["macInputRestart"]);
  assert.deepEqual(platformSignalsFor(cleared), []);
});

test("reclassifies the same device from current report status and clears old signals", () => {
  const initial = item("windows", { ...windows, service: "stopped" });
  const changed = {
    ...initial, status: "insufficient",
    preflight: { ...windows, space: "insufficient", tray: "stopped", receivedAt: "2026-12-29T00:01:00.000Z" },
  } as const;
  const unknown = {
    ...changed, status: "unknown",
    preflight: { ...changed.preflight, space: "unknown", tray: "running", session: "signed-out",
      receivedAt: "2026-12-29T00:02:00.000Z" },
  } as const;
  assert.deepEqual(platformSignalsFor(initial), ["service"]);
  assert.deepEqual(platformSignalsFor(changed), ["tray"]);
  assert.deepEqual(platformSignalsFor(unknown), ["signedOut"]);
  assert.deepEqual(platformSignalsFor({ ...unknown, status: "stale", preflight: null }), []);
});
