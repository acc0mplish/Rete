import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const observing = {
  phase: "observing",
  previousAt: "2099-01-01T00:00:00.000Z",
  firstAt: "2099-01-01T00:03:00.001Z",
  confirmedAt: null,
};
const confirmed = { ...observing, phase: "confirmed", confirmedAt: "2099-01-01T00:06:00.001Z" };
const device = {
  id: "pc_1",
  reportState: "normal",
  lastReportAt: observing.firstAt,
  collectionOutage: null,
  reportControl: { id: "pc_1", generation: 1, suspended: false, revision: "a".repeat(64), events: [] },
};

test("device detail accepts legacy, first receipt and both confirmation boundaries", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const detail of [
    { id: device.id },
    { ...device, reportRecovery: observing },
    { ...device, reportRecovery: { ...confirmed, confirmedAt: observing.firstAt } },
    { ...device, lastReportAt: confirmed.confirmedAt, reportRecovery: confirmed },
    { ...device, lastReportAt: "2099-01-01T00:07:00.000Z", reportRecovery: confirmed },
  ]) {
    body = { scopeRevision: request.scopeRevision, device: detail };
    assert.deepEqual(await inventory.getDevice(device.id, request), { ok: true, data: body });
  }
});

test("device detail rejects invalid recovery evidence after checking scope and device identity", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  const detail = { ...device, reportRecovery: observing };
  for (const invalid of [
    { ...detail, reportRecovery: null },
    { ...detail, reportRecovery: [] },
    { ...detail, reportRecovery: { ...observing, confirmedAt: undefined } },
    { ...detail, reportRecovery: { ...observing, extra: true } },
    { ...detail, reportRecovery: { ...observing, phase: "recovered" } },
    { ...detail, reportRecovery: { ...observing, previousAt: "2099-01-01T00:00:00Z" } },
    { ...detail, reportRecovery: { ...observing, previousAt: "2098-12-31T23:59:59.000+00:00" } },
    { ...detail, reportRecovery: { ...observing, previousAt: "2098-11-31T00:00:00.000Z" } },
    { ...detail, reportRecovery: { ...observing, previousAt: "2099-01-01T00:00:00.001Z" } },
    { ...detail, reportRecovery: { ...observing, confirmedAt: observing.firstAt } },
    { ...detail, reportRecovery: { ...confirmed, confirmedAt: null } },
    { ...detail, reportRecovery: { ...confirmed, confirmedAt: "2099-01-01T00:03:00.000Z" } },
    { ...detail, lastReportAt: "2099-01-01T00:06:00.002Z",
      reportRecovery: { ...confirmed, confirmedAt: "2099-01-01T00:06:00.002Z" } },
    { ...detail, reportRecovery: confirmed },
    { ...detail, lastReportAt: null },
    { ...detail, lastReportAt: "2099-01-01T00:03:00.002Z" },
    { ...detail, reportState: "delayed" },
    { ...detail, reportSuspended: true, reportControl: { ...device.reportControl, suspended: true } },
    { ...detail, collectionOutage: {} },
    { ...detail, collectionOutage: undefined },
    { ...detail, reportControl: undefined },
  ]) {
    body = { scopeRevision: request.scopeRevision, device: invalid };
    assert.deepEqual(await inventory.getDevice(device.id, request), unavailable, JSON.stringify(invalid));
  }

  body = { scopeRevision: "old", device: { ...detail, reportRecovery: null } };
  assert.deepEqual(await inventory.getDevice(device.id, request),
    { ok: false, error: { status: 403, code: "forbidden" } });
  body = { scopeRevision: request.scopeRevision, device: { ...detail, id: "other", reportRecovery: null } };
  assert.deepEqual(await inventory.getDevice(device.id, request),
    { ok: false, error: { status: 404, code: "not-found" } });
});
