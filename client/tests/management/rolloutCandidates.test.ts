import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, PreflightVersionEvidence } from "../../src/components/management/contracts.ts";
import { rolloutReason } from "../../src/components/management/rolloutCandidates.ts";

const windows = {
  arch: "x64",
  requiredMiB: 256,
  space: "enough",
  receivedAt: "2026-12-27T00:29:00.123Z",
  install: "system",
  service: "running",
  tray: "running",
  session: "active",
} as const;

const evidence: PreflightVersionEvidence = {
  source: "desktop",
  version: "1.0.0",
  target: "2.0.0",
  state: "below",
  receivedAt: windows.receivedAt,
};

const candidate = {
  id: "PC-1",
  generation: 1,
  os: "windows",
  status: "enough",
  preflight: windows,
  versionEvidence: evidence,
} satisfies BulkPreflightItem;

test("accepts supported platforms with below-target desktop reports", () => {
  assert.equal(rolloutReason(candidate), null);

  const { arch, requiredMiB, space, receivedAt } = windows;
  const common = { arch, requiredMiB, space, receivedAt };
  assert.equal(rolloutReason({
    ...candidate, os: "macos",
    preflight: { ...common, arch: "arm64", screen: "granted", input: "granted" },
  }), null);
  assert.equal(rolloutReason({
    ...candidate, os: "linux",
    preflight: { ...common, session: "wayland", capture: "available", input: "available" },
  }), null);
});

test("prefers status over report evidence", () => {
  for (const status of ["suspended", "outage", "never", "stale", "missing", "insufficient", "unknown"] as const) {
    assert.equal(rolloutReason({ ...candidate, status, preflight: null, generation: 0 }), status);
  }
});

test("rejects invalid preflight evidence before platform and architecture exclusions", () => {
  const invalid: Partial<BulkPreflightItem>[] = [
    { preflight: null },
    { preflight: { ...windows, space: "unknown", tray: "stopped" } },
    { os: "macos" },
    { os: "unknown" },
    { generation: 0 },
    { generation: 1.5 },
    { generation: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const change of invalid) {
    assert.equal(rolloutReason({ ...candidate, ...change }), "evidence");
  }

  assert.equal(rolloutReason({
    ...candidate, preflight: { ...windows, tray: "stopped", arch: "other" },
  }), "platform");
  assert.equal(rolloutReason({ ...candidate, preflight: { ...windows, session: "unknown" } }), "platform");
  assert.equal(rolloutReason({
    ...candidate, preflight: { ...windows, arch: "other" }, versionEvidence: undefined,
  }), "architecture");
});

test("requires complete same-report version evidence and classifies target, met and source", () => {
  assert.equal(rolloutReason({ ...candidate, versionEvidence: undefined }), "evidence");
  const cases: readonly [Partial<PreflightVersionEvidence>, ReturnType<typeof rolloutReason>][] = [
    [{ state: "unconfigured", target: null }, "target"],
    [{ state: "met", version: "2.0.0", source: "other" }, "met"],
    [{ source: "other" }, "source"],
    [{ source: "unreported", state: "unknown", version: null, target: null, receivedAt: null }, "evidence"],
    [{ receivedAt: "2026-12-27T00:29:00.124Z", state: "met", version: "2.0.0" }, "evidence"],
    [{ receivedAt: null }, "evidence"],
    [{ version: null }, "evidence"],
    [{ target: null }, "evidence"],
    [{ state: "unknown" }, "evidence"],
  ];
  for (const [change, reason] of cases) {
    assert.equal(rolloutReason({ ...candidate, versionEvidence: { ...evidence, ...change } }), reason);
  }
});
