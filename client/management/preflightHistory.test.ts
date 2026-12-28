import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1" };
const historyRequest = { ...request, includePreflightHistory: true } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const mac = { sequence: 9, os: "macos", version: "1.2.3", receivedAt: "2026-12-28T00:00:00.000Z" };
const windows = { sequence: 8, os: "windows", version: "1.2.2", receivedAt: "2026-12-27T00:00:00.000Z" };
const linux = { sequence: 5, os: "linux", version: "1.0.0", receivedAt: "2026-12-26T00:00:00.000Z" };
const common = { arch: "x64", requiredMiB: 256, space: "enough" };
const macCheck = { ...common, receivedAt: mac.receivedAt, screen: "restart-required", input: "denied" };
const windowsCheck = {
  ...common, receivedAt: windows.receivedAt, install: "system", service: "stopped",
  tray: "running", session: "active",
};
const linuxCheck = {
  ...common, receivedAt: linux.receivedAt, session: "wayland", capture: "approval-required", input: "unknown",
};

const legacyDevice = {
  id: "pc_1", os: mac.os, version: mac.version, lastReportAt: mac.receivedAt,
  profile: { kind: "missing", reason: "not-collected", observedAt: null },
  capabilities: [],
};
const macEntry = { sequence: mac.sequence, preflight: macCheck };
const windowsEntry = { sequence: windows.sequence, preflight: windowsCheck };
const linuxEntry = { sequence: linux.sequence, preflight: linuxCheck };
const missingLatest = { sequence: mac.sequence, preflight: null };
const device = {
  ...legacyDevice, preflight: macCheck, recentReports: [mac, windows, linux],
  preflightHistory: [macEntry, windowsEntry, linuxEntry],
};

function reportWindow(count: number) {
  const recentReports = Array.from({ length: count }, (_, index) => ({ ...mac, sequence: 30 - index }));
  const preflightHistory = recentReports.map(({ sequence }, index) => ({
    sequence, preflight: index === 0 ? macCheck : null,
  }));
  return { ...device, recentReports, preflightHistory };
}

test("getDevice sends preflight history opt-in independently of existing detail headers", async t => {
  const data = { ...request, device: legacyDevice };
  const otherOptions = {
    includePolicy: true, includePolicyHistory: true, includeDesktopHistory: true, includeReportCertificate: true,
  } as const;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(data));

  for (const [options, expectedHistory, expectedOthers] of [
    [request, null, null],
    [historyRequest, "1", null],
    [{ ...request, ...otherOptions }, null, "1"],
    [{ ...historyRequest, ...otherOptions }, "1", "1"],
  ] as const) {
    assert.deepEqual(await inventory.getDevice(device.id, options), { ok: true, data });
    const [url, init] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/clients/pc_1");
    assert.ok(init);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Rete-Preflight-History"), expectedHistory);
    for (const name of [
      "X-Rete-Policy-Observation", "X-Rete-Policy-History", "X-Rete-Desktop-History", "X-Rete-Report-Certificate",
    ]) assert.equal(headers.get(name), expectedOthers, name);
  }
});

test("getDevice preserves platform values, legacy omissions and explicit missing checks", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const detail of [
    legacyDevice,
    device,
    { ...device, preflightHistory: [macEntry, windowsEntry, { sequence: linux.sequence, preflight: null }] },
    { ...device, preflightHistory: [missingLatest, windowsEntry, linuxEntry] },
    { ...device, preflight: undefined, preflightHistory: [missingLatest, windowsEntry, linuxEntry] },
    { ...legacyDevice, lastReportAt: null, recentReports: [], preflightHistory: [] },
    reportWindow(20),
  ]) {
    data = { ...request, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, historyRequest), {
      ok: true, data: JSON.parse(JSON.stringify(data)),
    });
  }
});

test("getDevice rejects even empty preflight history without opt-in", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const detail of [device, { ...legacyDevice, lastReportAt: null, recentReports: [], preflightHistory: [] }]) {
    data = { ...request, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, request), unavailable);
  }
});

test("getDevice rejects tampered preflight histories", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const cases = {
    "null history": { ...device, preflightHistory: null },
    "missing reports": { ...device, recentReports: undefined },
    "unequal lengths": { ...device, preflightHistory: [macEntry, windowsEntry] },
    "entry order": { ...device, preflightHistory: [macEntry, linuxEntry, windowsEntry] },
    "duplicate sequence": {
      ...device, recentReports: [mac, mac, linux], preflightHistory: [macEntry, macEntry, linuxEntry],
    },
    "ascending sequence": {
      ...device, recentReports: [mac, linux, windows], preflightHistory: [macEntry, linuxEntry, windowsEntry],
    },
    "invalid sequence": {
      ...device, recentReports: [mac, windows, { ...linux, sequence: 0 }],
      preflightHistory: [macEntry, windowsEntry, { ...linuxEntry, sequence: 0 }],
    },
    "entry extra field": { ...device, preflightHistory: [macEntry, windowsEntry, { ...linuxEntry, extra: true }] },
    "entry missing preflight": { ...device, preflightHistory: [macEntry, windowsEntry, { sequence: linux.sequence }] },
    "invalid report version": { ...device, recentReports: [mac, windows, { ...linux, version: "1.0.0-01" }] },
    "invalid receipt with missing check": {
      ...device, recentReports: [mac, windows, { ...linux, receivedAt: "2026-02-30T00:00:00.000Z" }],
      preflightHistory: [macEntry, windowsEntry, { sequence: linux.sequence, preflight: null }],
    },
    "other platform's fields": { ...device, preflightHistory: [macEntry, windowsEntry, { ...linuxEntry, preflight: windowsCheck }] },
    "receipt mismatch": {
      ...device, preflightHistory: [macEntry, windowsEntry, { ...linuxEntry, preflight: { ...linuxCheck, receivedAt: windows.receivedAt } }],
    },
    "invalid platform combination": {
      ...device, preflightHistory: [macEntry, windowsEntry, { ...linuxEntry, preflight: { ...linuxCheck, session: "x11" } }],
    },
    "over limit": reportWindow(21),
  };

  for (const [label, detail] of Object.entries(cases)) {
    data = { ...request, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, historyRequest), unavailable, label);
  }
});

test("getDevice validates current preflight even when migrated latest history has a null check", async t => {
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  const migrated = { ...device, preflightHistory: [missingLatest, windowsEntry, linuxEntry] };
  const cases = {
    "current platform fields": { ...migrated, preflight: { ...windowsCheck, receivedAt: mac.receivedAt } },
    "current receipt": { ...migrated, preflight: { ...macCheck, receivedAt: windows.receivedAt } },
    "current field value": { ...migrated, preflight: { ...macCheck, screen: "available" } },
    "current extra field": { ...migrated, preflight: { ...macCheck, extra: true } },
    "latest report version": { ...migrated, version: windows.version },
    "latest report OS": { ...migrated, os: windows.os },
    "latest report timestamp": { ...migrated, lastReportAt: windows.receivedAt },
    "missing current check": { ...device, preflight: undefined },
    "contradictory current check": { ...device, preflight: { ...macCheck, input: "granted" } },
  };

  for (const [label, detail] of Object.entries(cases)) {
    data = { ...request, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, historyRequest), unavailable, label);
  }
});
