import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "synthetic-revision" };
const certificateRequest = { ...request, includeReportCertificate: true } as const;
const historyRequest = {
  ...request, includePolicy: true, includePolicyHistory: true, includeDesktopHistory: true,
} as const;
const certificate = {
  receivedAt: "2026-12-27T12:00:00.000Z",
  expiresAt: "2026-12-28T12:00:00.000Z",
  asOf: "2026-12-29T12:00:00.000Z",
};
const device = { id: "synthetic-device", lastReportAt: certificate.receivedAt };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

test("getDevice opts into report certificates independently of policy and history", async t => {
  const signal = new AbortController().signal;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    Response.json({
      ...request,
      device: new Headers(init.headers).has("X-Rete-Report-Certificate")
        ? { ...device, reportCertificate: certificate }
        : device,
    }));
  for (const [options, includeCertificate, includeHistory] of [
    [request, null, null],
    [certificateRequest, "1", null],
    [historyRequest, null, "1"],
    [{ ...historyRequest, ...certificateRequest }, "1", "1"],
  ] as const) {
    const detail = includeCertificate ? { ...device, reportCertificate: certificate } : device;
    assert.deepEqual(await inventory.getDevice(device.id, { ...options, signal }), {
      ok: true, data: { ...request, device: detail },
    });
    const [url, init] = fetch.mock.calls.at(-1)!.arguments;
    assert.ok(init);
    assert.equal(url, "/api/management/clients/synthetic-device");
    assert.equal(init.signal, signal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Rete-Scope-Revision"), request.scopeRevision);
    assert.equal(headers.get("X-Rete-Report-Certificate"), includeCertificate);
    for (const name of ["Policy-Observation", "Policy-History", "Desktop-History"]) {
      assert.equal(headers.get("X-Rete-" + name), includeHistory, name);
    }
  }
});

test("getDevice accepts omitted and null certificate evidence only as allowed by the opt-in", async t => {
  let detail: unknown = device;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...request, device: detail }));

  assert.deepEqual(await inventory.getDevice(device.id, certificateRequest), {
    ok: true, data: { ...request, device },
  });
  for (const reportCertificate of [null, certificate]) {
    detail = { ...device, reportCertificate };
    assert.deepEqual(await inventory.getDevice(device.id, request), unavailable);
  }

  const unreported = { ...device, lastReportAt: null, reportCertificate: null };
  detail = unreported;
  assert.deepEqual(await inventory.getDevice(device.id, certificateRequest), {
    ok: true, data: { ...request, device: unreported },
  });
});

test("getDevice rejects malformed certificate evidence and a mismatched last report time", async t => {
  let detail: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...request, device: detail }));

  for (const reportCertificate of [
    [], "synthetic", {}, { receivedAt: certificate.receivedAt, expiresAt: certificate.expiresAt },
    { ...certificate, fingerprint: "synthetic-fingerprint" },
    { ...certificate, receivedAt: "2026-12-27T12:00:00.001Z" },
    { ...certificate, expiresAt: "2026-02-30T12:00:00.000Z" },
    { ...certificate, asOf: "2026-12-29T12:00:00Z" },
    { ...certificate, asOf: "2026-12-29T21:00:00.000+09:00" },
  ]) {
    detail = { ...device, reportCertificate };
    assert.deepEqual(await inventory.getDevice(device.id, certificateRequest), unavailable,
      JSON.stringify(reportCertificate));
  }

  detail = { ...device, lastReportAt: null, reportCertificate: certificate };
  assert.deepEqual(await inventory.getDevice(device.id, certificateRequest), unavailable);
});

test("getDevice preserves authentication, authorization and scope revision checks on certificate requests", async t => {
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    response = Response.json({ code }, { status });
    assert.deepEqual(await inventory.getDevice(device.id, certificateRequest), {
      ok: false, error: { status, code },
    });
  }
  response = Response.json({
    scopeRevision: "stale-revision", device: { ...device, reportCertificate: certificate },
  });
  assert.deepEqual(await inventory.getDevice(device.id, certificateRequest), forbidden);
});
