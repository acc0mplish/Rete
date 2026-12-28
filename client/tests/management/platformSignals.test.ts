import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem } from "../../src/components/management/contracts.ts";
import {
  hasUnknownPlatformSignal, platformSignals, platformSignalsFor,
} from "../../src/components/management/platformSignals.ts";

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
    "winInstallUnknown", "winServiceUnknown", "winTrayUnknown", "winSessionUnknown",
    "linuxSessionUnknown", "linuxCaptureUnknown", "linuxInputUnknown",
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
  assert.deepEqual(platformSignalsFor(item("windows", { ...windows, install: "unknown", service: "unknown" })),
    ["winInstallUnknown", "winServiceUnknown"]);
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
  })), ["headless", "linuxCaptureUnknown", "linuxInputUnknown"]);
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
      const report = item("macos", { ...macos, screen, input });
      assert.deepEqual(platformSignalsFor(report),
        [...screenSignals, ...inputSignals], `screen=${screen}, input=${input}`);
      assert.equal(hasUnknownPlatformSignal(report), screen === "unknown" || input === "unknown");
    }
  }
});

test("classifies each reported Windows and Linux unknown in filter order", () => {
  const cases = [
    [item("windows", { ...windows, service: "unknown" }), ["winServiceUnknown"]],
    [item("windows", { ...windows, tray: "unknown" }), ["winTrayUnknown"]],
    [item("windows", { ...windows, session: "unknown" }), ["winSessionUnknown"]],
    [item("windows", {
      ...windows, install: "unknown", service: "unknown", tray: "unknown", session: "unknown",
    }), ["winInstallUnknown", "winServiceUnknown", "winTrayUnknown", "winSessionUnknown"]],
    [item("linux", { ...linux, session: "unknown" }), ["linuxSessionUnknown"]],
    [item("linux", { ...linux, capture: "unknown" }), ["linuxCaptureUnknown"]],
    [item("linux", { ...linux, input: "unknown" }), ["linuxInputUnknown"]],
    [item("linux", { ...linux, session: "unknown", capture: "unknown", input: "unknown" }),
      ["linuxSessionUnknown", "linuxCaptureUnknown", "linuxInputUnknown"]],
  ] as const;
  for (const [report, expected] of cases) {
    assert.deepEqual(platformSignalsFor(report), expected);
    assert.equal(hasUnknownPlatformSignal(report), true, expected.join(", "));
  }
});

test("excludes absent, inactive, invalid and non-platform unknown reports", () => {
  const unknownService = { ...windows, service: "unknown" } as const;
  for (const status of ["never", "missing", "stale", "suspended", "outage"] as const) {
    assert.equal(hasUnknownPlatformSignal(item("windows", null, status)), false, status);
    assert.equal(hasUnknownPlatformSignal(item("windows", unknownService, status)), false, status);
  }
  const cases = [
    item("windows", unknownService, "unknown"),
    item("linux", unknownService),
    item("windows", { ...windows, install: "unknown" }),
    item("windows", { ...windows, install: "user", service: "not-applicable" }),
    item("windows", { ...windows, space: "unknown" }),
    item("windows", { ...windows, arch: "other" }),
  ];
  for (const report of cases) {
    assert.equal(hasUnknownPlatformSignal(report), false, JSON.stringify(report));
  }
  assert.equal(hasUnknownPlatformSignal(item("windows", { ...unknownService, space: "unknown" })), true);
});

test("clears platform unknowns after the same device sends a known report", () => {
  const initial = item("windows", { ...windows, service: "unknown", session: "unknown" });
  const updated = {
    ...initial,
    preflight: { ...windows, tray: "stopped", receivedAt: "2026-12-29T00:01:00.000Z" },
  } as const;
  assert.equal(hasUnknownPlatformSignal(initial), true);
  assert.deepEqual(platformSignalsFor(updated), ["tray"]);
  assert.equal(hasUnknownPlatformSignal(updated), false);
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
