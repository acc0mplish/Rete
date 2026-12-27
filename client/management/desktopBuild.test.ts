import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const scopeRevision = "rev-1";
const desktopBuild = {
  schemaVersion: 1, version: "1.2.3-rc.1+build", os: "macos", profile: "controller",
  terminalExcluded: true, microphoneExcluded: false, receivedAt: "2026-12-28T00:00:00.000Z",
};
const { os, version, receivedAt } = desktopBuild;
const legacyDevice = {
  id: "pc_1", os, version, lastReportAt: receivedAt,
  profile: { kind: "missing", reason: "not-collected", observedAt: null },
  capabilities: [],
};
const device = {
  ...legacyDevice,
  recentReports: [{ sequence: 2, os, version, receivedAt }, { sequence: 1, os, version, receivedAt }],
  featureHistory: [{ sequence: 1, modules: { terminal: "available" } }],
};

test("getDevice accepts desktop build evidence alongside past feature history and accepts legacy detail", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const detail of [
    legacyDevice, device, { ...device, desktopBuild },
    { ...legacyDevice, desktopBuild, recentReports: device.recentReports },
  ]) {
    body = { scopeRevision, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, { scopeRevision }), { ok: true, data: body });
  }
});

test("getDevice requires a matching newest desktop report even without featureHistory", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const latest = device.recentReports[0];
  for (const recentReports of [
    [{ ...latest, version: "1.2.4" }], [{ ...latest, os: "linux" }],
    [{ ...latest, receivedAt: "2026-12-28T00:00:01.000Z" }],
    undefined, [], { 0: latest }, [null],
    ...[undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(sequence => [{ ...latest, sequence }]),
  ]) {
    body = { scopeRevision, device: { ...legacyDevice, desktopBuild, recentReports } };
    assert.deepEqual(await inventory.getDevice(device.id, { scopeRevision }),
      { ok: false, error: { status: 503, code: "unavailable" } }, JSON.stringify(body));
  }
});

test("getDevice validates every desktop report without featureHistory, allowing gaps and clock rollback", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const latest = { sequence: 9, os, version, receivedAt };
  const older = { sequence: 2, os: "linux", version: "1.0.0", receivedAt: "2026-12-29T00:00:00.000Z" };
  const reports = Array.from({ length: 21 }, (_, i) => ({ ...latest, sequence: 21 - i }));
  for (const recentReports of [[latest, older], reports.slice(0, 20)]) {
    body = { scopeRevision, device: { ...legacyDevice, desktopBuild, recentReports } };
    assert.deepEqual(await inventory.getDevice(device.id, { scopeRevision }), { ok: true, data: body });
  }
  for (const recentReports of [
    [latest, older, { ...older, sequence: 3 }], [latest, older, older], reports,
    [latest, older, null], [{ ...latest, extra: true }],
    ...[{ sequence: 0 }, { sequence: 1.5 }, { os: "unknown" }, { version: "1.0.0-01" },
      { receivedAt: "2026-02-30T00:00:00.000Z" }, { receivedAt: undefined }, { extra: true },
    ].map(change => [latest, { ...older, ...change }]),
  ]) {
    body = { scopeRevision, device: { ...legacyDevice, desktopBuild, recentReports } };
    assert.deepEqual(await inventory.getDevice(device.id, { scopeRevision }),
      { ok: false, error: { status: 503, code: "unavailable" } }, JSON.stringify(recentReports));
  }
});

test("getDevice rejects malformed, mismatched, and mixed current desktop build evidence", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const detail of [
    ...[null, [], {}, { ...desktopBuild, extra: true },
      { ...desktopBuild, schemaVersion: "1" },
      { ...desktopBuild, terminalExcluded: 1 },
      { ...desktopBuild, microphoneExcluded: undefined },
      { ...desktopBuild, profile: "unknown" },
      { ...desktopBuild, os: "linux" },
      { ...desktopBuild, version: "1.2.4" },
      { ...desktopBuild, receivedAt: "2026-12-28T00:00:01.000Z" },
    ].map(build => ({ ...device, desktopBuild: build })),
    { ...device, desktopBuild, lastReportAt: null },
    { ...device, desktopBuild, featureHistory: [{ ...device.featureHistory[0], sequence: 2 }] },
    ...[{ os: "linux" }, { version: "1.2.4" }, { receivedAt: "2026-12-28T00:00:01.000Z" },
      { receivedAt: undefined }, { sequence: undefined },
    ].map(change => ({
      ...device, desktopBuild, recentReports: [{ ...device.recentReports[0], ...change }, device.recentReports[1]],
    })),
    { ...device, desktopBuild, frontendBuild: null },
    { ...device, desktopBuild, frontendBuild: { profile: "full", terminal: true, clipboard: true, receivedAt } },
    { ...device, desktopBuild, profile: { kind: "observed", value: "full", observedAt: receivedAt } },
    { ...device, desktopBuild, capabilities: [{ id: "terminal" }] },
    { ...device, desktopBuild, capabilities: {} },
    ...["1.2.3-01", "01.2.3", "1.2.3+" + "a".repeat(123)].map(invalidVersion => ({
      ...device, version: invalidVersion, desktopBuild: { ...desktopBuild, version: invalidVersion },
    })),
    ...["2026-12-28T00:00:00Z", "2026-02-30T00:00:00.000Z"].map(invalidTime => ({
      ...device, lastReportAt: invalidTime, desktopBuild: { ...desktopBuild, receivedAt: invalidTime },
    })),
  ]) {
    body = { scopeRevision, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, { scopeRevision }),
      { ok: false, error: { status: 503, code: "unavailable" } }, JSON.stringify(detail));
  }
});
