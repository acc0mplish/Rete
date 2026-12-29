import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceRecord, PlatformPreflight } from "../src/components/management/contracts.ts";
import {
  checkInvalidation, checkSnapshot, compareChecks, copyPreflight,
} from "../src/components/management/preflightCompare.ts";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "scope" };
const historyRequest = { ...request, includePreflightHistory: true } as const;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const id = "pc1";
const revision = "a".repeat(64);
const receivedAt = "2026-12-27T00:00:00.000Z";
const laterAt = "2026-12-27T00:01:00.000Z";
const common = { arch: "x64", space: "enough", requiredMiB: 256, receivedAt } as const;
const legacy = { ...common, session: "wayland", capture: "available", input: "unknown" } as const;
const portal = { ...legacy, capturePath: "portal" } as const;
const wlr = { ...legacy, capturePath: "wlr" } as const;
const x11 = { ...legacy, session: "x11", capturePath: "x11" } as const;
const approval = { ...portal, capture: "approval-required", input: "approval-required" } as const;
const legacyApproval: PlatformPreflight = { ...legacy, capture: "approval-required" };
const macos = { ...common, screen: "granted", input: "granted", capturePath: "portal" } as const;
const windows = {
  ...common, install: "user", service: "not-applicable", tray: "running", session: "active",
  capturePath: "x11",
} as const;
const valid = { x11, portal, wlr, approval, legacy, legacyApproval };
const invalid = [
  ["unknown path", "linux", { ...portal, capturePath: "other" }],
  ["null path", "linux", { ...portal, capturePath: null }],
  ["explicit undefined path", "linux", { ...portal, capturePath: undefined }],
  ["portal on X11", "linux", { ...portal, session: "x11" }],
  ["wlroots on X11", "linux", { ...wlr, session: "x11" }],
  ["X11 on Wayland", "linux", { ...x11, session: "wayland" }],
  ["path on headless session", "linux", { ...portal, session: "headless", capture: "blocked" }],
  ["path on unknown session", "linux", { ...portal, session: "unknown" }],
  ["wlroots capture approval", "linux", { ...wlr, capture: "approval-required" }],
  ["wlroots input approval", "linux", { ...wlr, input: "approval-required" }],
  ["X11 approval", "linux", { ...x11, capture: "approval-required" }],
  ["extra key with valid path", "linux", { ...portal, extra: true }],
  ["macOS path", "macos", macos],
  ["Windows path", "windows", windows],
] as const;

const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
function device(preflight: PlatformPreflight, os: DeviceRecord["os"] = "linux", sequence = 42): DeviceRecord {
  return {
    id, name: "기기", alias: "기기", owner: "운영팀", site: { id: "site-1", label: "사업장" }, group: null,
    os, version: "2.1.0", lastReportAt: preflight.receivedAt, reportState: "normal", collectionOutage: null,
    reportControl: { id, revision, generation: 2, suspended: false, events: [] },
    profile: missing, capabilities: [], lastError: missing, history: missing, preflight,
    recentReports: [{ sequence, receivedAt: preflight.receivedAt, os, version: "2.1.0" }],
  };
}

function snapshot(record: DeviceRecord) {
  const evidence = checkSnapshot(record);
  assert.ok(evidence);
  return evidence;
}

test("copies every registered Linux capture path and preserves omitted legacy paths", () => {
  for (const [label, preflight] of Object.entries(valid)) {
    const copy = copyPreflight("linux", preflight);
    assert.deepEqual(copy, preflight, label);
    assert.notEqual(copy, preflight, label);
  }
});

test("rejects unregistered paths, incompatible combinations and extra fields", () => {
  for (const [label, os, preflight] of invalid) {
    assert.equal(copyPreflight(os, preflight as unknown as PlatformPreflight), null, label);
  }
});

test("compares path-only changes and omissions without inferring the path from the session", () => {
  for (const [before, after, beforeLabel, afterLabel] of [
    [portal, wlr, "Wayland 포털", "Wayland wlroots"],
    [wlr, legacy, "Wayland wlroots", "미확인"],
    [legacy, portal, "미확인", "Wayland 포털"],
  ] as const) {
    const baseline = snapshot(device(before));
    const current = snapshot(device({ ...after, receivedAt: laterAt }, "linux", 43));
    assert.deepEqual(baseline.preflight, before);
    assert.deepEqual(current.preflight, { ...after, receivedAt: laterAt });
    assert.deepEqual(compareChecks(baseline, current), {
      kind: "changed", changes: [{ field: "capturePath", before: beforeLabel, after: afterLabel }],
    });
  }
});

test("rejects conflicting paths or omissions at the same sequence", () => {
  const baseline = snapshot(device(portal));
  assert.deepEqual(compareChecks(baseline, snapshot(device(portal))), { kind: "waiting", changes: [] });
  for (const preflight of [wlr, legacy]) {
    const duplicate = snapshot(device(preflight));
    assert.equal(checkInvalidation(baseline, duplicate), "conflict");
    assert.deepEqual(compareChecks(baseline, duplicate), { kind: "invalid", changes: [] });
  }
});

test("invalidates comparison when the installation is replaced or its check is missing", () => {
  const baseline = snapshot(device(portal));
  const replacement = device({ ...wlr, receivedAt: laterAt }, "linux", 43);
  const current = snapshot({
    ...replacement, reportControl: { ...replacement.reportControl!, generation: 3 },
  });
  const { preflight: _preflight, ...withoutCheck } = replacement;
  const missingCheck = checkSnapshot(withoutCheck);
  assert.equal(missingCheck, null);
  assert.equal(checkInvalidation(baseline, current), "binding");
  assert.equal(checkInvalidation(baseline, missingCheck), "missing");
});

test("bulk preview preserves capture paths and rejects invalid paths atomically", async t => {
  const body = { targets: [id, "pc2"].map(id => ({ id, editVersion: revision })) };
  const item = { id, generation: 2, os: "linux", status: "enough", preflight: legacy };
  const page = {
    ...request, asOf: laterAt, items: [item, { ...item, id: "pc2" }],
  };
  let payload: unknown = page;
  // JSON serialization would erase the explicit undefined input used to check optional-field strictness.
  t.mock.method(globalThis, "fetch", async () => Object.assign(new Response(), { json: async () => payload }));
  for (const [label, preflight] of Object.entries(valid)) {
    payload = { ...page, items: [item, { ...page.items[1], preflight }] };
    assert.deepEqual(await inventory.previewPreflight!(body, request), { ok: true, data: payload }, label);
  }
  for (const [label, os, preflight] of invalid) {
    payload = { ...page, items: [item, { ...page.items[1], os, preflight }] };
    assert.deepEqual(await inventory.previewPreflight!(body, request), unavailable, label);
  }
});

test("detail history preserves paths and requires the latest check to match the current path", async t => {
  const current = device(portal);
  const older = { ...wlr, receivedAt: "2026-12-26T23:59:00.000Z" };
  const detail = {
    ...current,
    recentReports: [...current.recentReports!, {
      sequence: 41, os: "linux", version: current.version, receivedAt: older.receivedAt,
    }],
    preflightHistory: [{ sequence: 42, preflight: portal }, { sequence: 41, preflight: older }],
  };
  let payload: unknown = { ...request, device: detail };
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  assert.deepEqual(await inventory.getDevice(id, historyRequest), { ok: true, data: payload });
  for (const preflight of [wlr, legacy, null]) {
    payload = { ...request, device: {
      ...detail, preflightHistory: [{ sequence: 42, preflight }, detail.preflightHistory[1]],
    } };
    assert.deepEqual(await inventory.getDevice(id, historyRequest), unavailable);
  }
  payload = { ...request, device: {
    ...detail, preflight: legacy, preflightHistory: [{ sequence: 42, preflight: null }, detail.preflightHistory[1]],
  } };
  assert.deepEqual(await inventory.getDevice(id, historyRequest), { ok: true, data: payload });
  payload = { ...request, device: {
    ...detail, preflightHistory: [detail.preflightHistory[0], { sequence: 41, preflight: null }],
  } };
  assert.deepEqual(await inventory.getDevice(id, historyRequest), { ok: true, data: payload });
  payload = { ...request, device: {
    ...detail, preflightHistory: [
      detail.preflightHistory[0], { sequence: 41, preflight: { ...older, capturePath: "x11" } },
    ],
  } };
  assert.deepEqual(await inventory.getDevice(id, historyRequest), unavailable);
});

test("detail validates explicit paths even when the server omits history", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Object.assign(new Response(), { json: async () => payload }));
  for (const options of [request, historyRequest]) {
    for (const [label, preflight] of Object.entries(valid)) {
      payload = { ...request, device: device(preflight) };
      assert.deepEqual(await inventory.getDevice(id, options), { ok: true, data: payload }, label);
    }
    for (const [label, os, preflight] of invalid) {
      payload = { ...request, device: device(preflight as unknown as PlatformPreflight, os) };
      assert.deepEqual(await inventory.getDevice(id, options), unavailable, label);
    }
  }
});
