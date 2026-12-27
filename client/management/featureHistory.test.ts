import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const id = "pc_1";
const request = { scopeRevision: "rev-1" };
const report = (sequence: number) => ({
  sequence, receivedAt: "2099-01-01T00:00:00.000Z", os: "linux", version: "1.0.0",
});
const entry = (sequence: number) => ({
  sequence, modules: { terminal: "available", "clipboard.text-image": "policy-blocked", "core.host": "not-applicable" },
});
const recentReports = [report(7), report(4), report(2)];
const featureHistory = [entry(7), { sequence: 2, modules: { terminal: "permission-required" } }];
const device = { id, recentReports, featureHistory };

test("getDevice accepts legacy responses and sparse or full feature history", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const detail of [
    { id },
    { id, recentReports },
    device,
    {
      id,
      recentReports: Array.from({ length: 20 }, (_, index) => report(20 - index)),
      featureHistory: Array.from({ length: 20 }, (_, index) => entry(20 - index)),
    },
  ]) {
    body = { scopeRevision: request.scopeRevision, device: detail };
    assert.deepEqual(await inventory.getDevice(id, request), { ok: true, data: body });
  }
});

test("getDevice rejects malformed or unbound feature history", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const detail of [
    ...[null, {}, [], Array.from({ length: 21 }, (_, index) => entry(21 - index)),
      [null], [{ sequence: 7 }], [{ modules: entry(7).modules }], [{ ...entry(7), extra: true }],
      [entry(6)], [entry(7), entry(7)], [entry(2), entry(7)],
      ...[0, -1, 7.5, "7", Number.MAX_SAFE_INTEGER + 1].map(sequence => [{ ...entry(7), sequence }]),
      ...[null, [], {}, { terminal: "unknown" }, { terminal: "not-applicable" },
        { "clipboard.text-image": "not-applicable" }, { "core.host": true },
        { terminal: "available", unexpected: "available" }, JSON.parse('{"__proto__":"available"}'),
      ].map(modules => [{ sequence: 7, modules }]),
    ].map(featureHistory => ({ ...device, featureHistory })),
    ...[undefined, null, {}, [], [null], [report(7), report(2), report(4)],
      [report(7), report(7), report(2)], [report(7), report(2), report(0)],
      Array.from({ length: 21 }, (_, index) => report(21 - index)),
    ].map(recentReports => ({ ...device, recentReports })),
  ]) {
    body = { scopeRevision: request.scopeRevision, device: detail };
    assert.deepEqual(await inventory.getDevice(id, request),
      { ok: false, error: { status: 503, code: "unavailable" } }, JSON.stringify(detail));
  }
});
