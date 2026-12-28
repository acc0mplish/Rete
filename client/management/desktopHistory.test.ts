import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1" };
const desktopRequest = { ...request, includeDesktopHistory: true } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const latest = { sequence: 9, os: "macos", version: "1.2.3", receivedAt: "2026-12-27T00:00:00.000Z" };
const older = { sequence: 4, os: "linux", version: "1.0.0", receivedAt: "2026-12-28T00:00:00.000Z" };
const build = {
  schemaVersion: 1, os: latest.os, version: latest.version, profile: "controller",
  terminalExcluded: true, microphoneExcluded: false,
};
const latestEntry = { sequence: latest.sequence, build };
const olderEntry = { sequence: older.sequence, build: { ...build, os: older.os, version: older.version } };
const legacyDevice = {
  id: "pc_1", os: latest.os, version: latest.version, lastReportAt: latest.receivedAt,
  profile: { kind: "missing", reason: "not-collected", observedAt: null },
  capabilities: [],
};
const currentBuild = { ...build, receivedAt: latest.receivedAt };
const device = {
  ...legacyDevice, desktopBuild: currentBuild,
  recentReports: [latest, older], desktopHistory: [latestEntry, olderEntry],
};

test("getDevice sends desktop history opt-in independently of policy headers", async t => {
  const data = { ...request, device: legacyDevice };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));
  for (const [options, expected] of [
    [request, [null, null, null]],
    [desktopRequest, ["1", null, null]],
    [{ ...request, includePolicy: true, includePolicyHistory: true }, [null, "1", "1"]],
    [{ ...desktopRequest, includePolicy: true, includePolicyHistory: true }, ["1", "1", "1"]],
  ] as const) {
    assert.deepEqual(await inventory.getDevice(device.id, options), { ok: true, data });
    const [url, init] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/clients/pc_1");
    const headers = new Headers(init.headers);
    assert.deepEqual([
      headers.get("X-Rete-Desktop-History"),
      headers.get("X-Rete-Policy-Observation"),
      headers.get("X-Rete-Policy-History"),
    ], expected);
  }
});

test("getDevice accepts sparse desktop evidence, legacy omissions and empty unreported history", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const feature = { sequence: older.sequence, modules: { terminal: "available" } };
  const missingLatest = { sequence: latest.sequence, build: null };
  const missingOlder = { sequence: older.sequence, build: null };
  const reports = Array.from({ length: 20 }, (_, index) => ({ ...latest, sequence: 30 - index }));
  for (const detail of [
    device,
    { ...legacyDevice, recentReports: [latest, older], desktopHistory: [missingLatest, olderEntry] },
    { ...device, desktopHistory: [missingLatest, olderEntry] },
    { ...device, desktopHistory: [latestEntry, missingOlder], featureHistory: [feature] },
    { ...legacyDevice, recentReports: [latest], desktopHistory: [missingLatest] },
    { ...legacyDevice, lastReportAt: null, recentReports: [], desktopHistory: [] },
    {
      ...device, recentReports: reports,
      desktopHistory: reports.map(({ sequence }, index) => ({ sequence, build: index === 0 ? build : null })),
    },
  ]) {
    data = { ...request, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, desktopRequest), { ok: true, data });
  }

  data = { ...request, device };
  assert.deepEqual(await inventory.getDevice(device.id, request), unavailable);
});

test("getDevice rejects malformed or misaligned desktop history and reports", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const reports = Array.from({ length: 21 }, (_, index) => ({ ...latest, sequence: 30 - index }));
  for (const detail of [
    ...[
      null, {}, [], [latestEntry], [olderEntry, latestEntry], [latestEntry, latestEntry],
      [latestEntry, { ...olderEntry, sequence: 3 }], [latestEntry, { ...olderEntry, extra: true }],
      [latestEntry, { sequence: older.sequence }], [latestEntry, { build: olderEntry.build }],
      ...[
        { receivedAt: older.receivedAt }, { schemaVersion: 2 }, { schemaVersion: undefined },
        { profile: "unknown" }, { terminalExcluded: 1 }, { microphoneExcluded: undefined },
        { version: latest.version }, { os: latest.os },
      ].map(change => [latestEntry, { ...olderEntry, build: { ...olderEntry.build, ...change } }]),
    ].map(desktopHistory => ({ ...device, desktopHistory })),
    ...[
      null, undefined, [], [older, latest], [latest, latest],
      [latest, { ...older, sequence: latest.sequence + 1 }],
      [latest, { ...older, sequence: 0 }], [latest, { ...older, sequence: 1.5 }],
      [latest, { ...older, sequence: Number.MAX_SAFE_INTEGER + 1 }],
      [latest, { ...older, receivedAt: "2026-02-30T00:00:00.000Z" }],
      [latest, { ...older, version: "1.0.0-01" }], [latest, { ...older, extra: true }],
    ].map(recentReports => ({
      ...legacyDevice, recentReports,
      desktopHistory: Array.isArray(recentReports)
        ? recentReports.map(({ sequence }) => ({ sequence, build: null }))
        : [latestEntry, olderEntry],
    })),
    {
      ...legacyDevice, recentReports: reports,
      desktopHistory: reports.map(({ sequence }) => ({ sequence, build: null })),
    },
  ]) {
    data = { ...request, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, desktopRequest), unavailable, JSON.stringify(detail));
  }
});

test("getDevice rejects contradictory current evidence and same-sequence feature evidence", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const missingLatest = { sequence: latest.sequence, build: null };
  for (const detail of [
    { ...device, desktopBuild: undefined },
    ...[
      { profile: "agent" }, { terminalExcluded: false }, { microphoneExcluded: true },
    ].map(change => ({ ...device, desktopBuild: { ...currentBuild, ...change } })),
    {
      ...legacyDevice, lastReportAt: older.receivedAt,
      recentReports: device.recentReports, desktopHistory: [missingLatest, olderEntry],
    },
    {
      ...legacyDevice, recentReports: device.recentReports, desktopHistory: [missingLatest, olderEntry],
      featureHistory: [{ sequence: older.sequence, modules: { terminal: "available" } }],
    },
  ]) {
    data = { ...request, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, desktopRequest), unavailable, JSON.stringify(detail));
  }
});
