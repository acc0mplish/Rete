import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, PlatformPreflight } from "../../src/components/management/contracts.ts";
import { actionCounts, preflightAction, type PreflightAction } from "../../src/components/management/preflightActions.ts";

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
  status: BulkPreflightItem["status"] = preflight?.space ?? "missing",
): BulkPreflightItem {
  return { id: "PC-1", generation: 1, os: "unknown", status, preflight };
}

const blocked = { ...windows, service: "stopped", tray: "unknown" } as const;
const insufficient = { ...blocked, space: "insufficient" } as const;

test("missing or unavailable evidence takes precedence over diagnostics", () => {
  assert.equal(preflightAction(device(null, "enough")), "evidence");
  for (const status of ["never", "outage", "suspended", "stale", "missing"] as const) {
    assert.equal(preflightAction(device(null, status)), "evidence", status);
    assert.equal(preflightAction(device(insufficient, status)), "evidence", status);
  }
});

test("classifies each device by its highest-priority follow-up action", () => {
  const cases: readonly [string, PlatformPreflight, PreflightAction][] = [
    ["space alone", { ...windows, space: "insufficient" }, "space"],
    ["Windows service", { ...windows, service: "stopped" }, "platform"],
    ["macOS permission", { ...macos, screen: "denied" }, "platform"],
    ["Linux session", { ...linux, session: "headless" }, "platform"],
    ["space before platform and unknown", insufficient, "space"],
    ["platform before unknown", blocked, "platform"],
    ["unknown diagnostic", { ...windows, tray: "unknown" }, "unknown"],
    ["unknown space", { ...windows, space: "unknown" }, "unknown"],
    ["no reason", windows, "none"],
  ];
  for (const [label, preflight, expected] of cases) {
    assert.equal(preflightAction(device(preflight)), expected, label);
  }
});

test("counts each of 100 devices once and preserves input order", () => {
  const fixtures = [
    device(blocked),
    device(null, "never"),
    device(windows),
    device(insufficient),
    device({ ...linux, capture: "unknown" }),
    device({ ...macos, screen: "denied" }),
  ];
  const items = Object.freeze(Array.from({ length: 100 }, (_, index) => Object.freeze({
    ...fixtures[index % fixtures.length]!,
    id: `PC-${100 - index}`,
  })));
  const originalOrder = items.map(({ id }) => id);

  const counts = actionCounts(items);
  assert.deepEqual(counts, { evidence: 17, space: 17, platform: 33, unknown: 16, none: 17 });
  assert.equal(Object.values(counts).reduce((total, count) => total + count, 0), 100);
  assert.deepEqual(items.map(({ id }) => id), originalOrder);
});
