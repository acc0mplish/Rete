import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem } from "../../src/components/management/contracts.ts";
import { rolloutReport } from "../../src/components/management/rolloutReport.ts";

const base = {
  generation: 1, os: "windows", arch: "x64", target: "2.0.0+stable",
  asOf: "2026-12-27T00:29:00.123Z",
} as const;
const receivedAt = "2026-12-27T00:29:00.124Z";
const preflight = {
  arch: "x64", requiredMiB: 256, space: "enough", receivedAt,
  install: "system", service: "running", tray: "running", session: "active",
} as const;
const versionEvidence = {
  source: "desktop", version: "2.0.0", target: base.target, state: "met", receivedAt,
} as const;
const item = {
  id: "PC-1", generation: base.generation, os: base.os, status: "enough", preflight, versionEvidence,
} satisfies BulkPreflightItem;
const unreported = {
  source: "unreported", version: null, target: null, state: "unknown", receivedAt: null,
} as const;

test("classifies only valid desktop evidence received after the baseline", () => {
  assert.equal(rolloutReport(base, item), "met");
  assert.equal(rolloutReport(base, {
    ...item, versionEvidence: { ...versionEvidence, version: "1.9.0", state: "below" },
  }), "below");
  for (const reportAt of ["2026-12-27T00:29:00.122Z", base.asOf]) {
    assert.equal(rolloutReport(base, {
      ...item,
      preflight: { ...preflight, receivedAt: reportAt },
      versionEvidence: { ...versionEvidence, receivedAt: reportAt },
    }), "waiting");
  }
});

test("confirmed changes take precedence over unavailable, old, or failing evidence", () => {
  const changes: Partial<BulkPreflightItem>[] = [
    { generation: 2, os: "unknown", status: "never", preflight: null, versionEvidence: unreported },
    { os: "macos", status: "missing", preflight: null },
    { preflight: { ...preflight, arch: "arm64", tray: "stopped", receivedAt: base.asOf },
      versionEvidence: { ...versionEvidence, receivedAt: base.asOf } },
    { status: "suspended", preflight: null, versionEvidence: { ...versionEvidence, target: "2.0.0+next" } },
    { status: "missing", preflight: null, versionEvidence: { ...versionEvidence, target: null, state: "unconfigured" } },
  ];
  for (const change of changes) {
    assert.equal(rolloutReport(base, { ...item, ...change }), "changed");
  }
});

test("unknown values and unusable reports stay unverified", () => {
  const changes: Partial<BulkPreflightItem>[] = [
    { os: "unknown", status: "never", preflight: null, versionEvidence: unreported },
    { status: "outage", preflight: null },
    { status: "suspended", preflight: null },
    { status: "stale", preflight: null,
      versionEvidence: { ...versionEvidence, receivedAt: "2026-12-27T00:25:00.000Z" } },
    { status: "missing", preflight: null },
    { status: "insufficient", preflight: { ...preflight, space: "insufficient" } },
    { status: "unknown", preflight: { ...preflight, space: "unknown" } },
    { preflight: { ...preflight, arch: "other" } },
    { preflight: { ...preflight, tray: "stopped" } },
    { versionEvidence: undefined },
    { versionEvidence: { ...versionEvidence, source: "other" } },
    { versionEvidence: { ...versionEvidence, source: "other", version: "1.9.0", state: "below" } },
    { preflight: { ...preflight, tray: "stopped", receivedAt: base.asOf },
      versionEvidence: { ...versionEvidence, receivedAt: base.asOf } },
  ];
  for (const change of changes) {
    assert.equal(rolloutReport(base, { ...item, ...change }), "unverified");
  }
});
