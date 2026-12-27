import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchManagementTrust, parseManagementTrust } from "../src/lib/management-trust.ts";

const organization = {
  pin: { status: "not_configured", verified: false },
  certificate: { status: "not_configured", verified: false },
  registration_allowed: false,
  block_reason: "verified_organization_trust_required",
  auto_registration_allowed: false,
};

const configured = {
  relay_pin: { source: "configured_fingerprint", status: "configured" },
  organization_registration: organization,
};

test("accepts each relay state while organization registration remains blocked", () => {
  assert.deepEqual(parseManagementTrust(configured), configured);
  for (const status of ["previously_stored", "not_observed"]) {
    const payload = {
      ...configured,
      relay_pin: { source: "trust_on_first_use", status },
    };
    assert.deepEqual(parseManagementTrust(payload), payload);
  }
});

test("rejects incomplete, inconsistent, or expanded trust responses", () => {
  for (const relay_pin of [
    null,
    { source: "unknown", status: "configured" },
    { source: "configured_fingerprint", status: "previously_stored" },
    { source: "trust_on_first_use", status: "configured" },
    { ...configured.relay_pin, fingerprint: "unexpected data" },
  ]) {
    assert.throws(() => parseManagementTrust({ ...configured, relay_pin }), /Invalid management trust/);
  }

  for (const organization_registration of [
    {},
    { ...organization, pin: { status: "configured", verified: false } },
    { ...organization, certificate: { status: "not_configured", verified: true } },
    { ...organization, pin: { status: "not_configured", verified: "false" } },
    { ...organization, registration_allowed: true },
    { ...organization, auto_registration_allowed: true },
    { ...organization, block_reason: "unknown" },
  ]) {
    assert.throws(() => parseManagementTrust({ ...configured, organization_registration }), /Invalid management trust/);
  }

  for (const payload of [null, [], { relay_pin: configured.relay_pin }, { ...configured, extra: true }]) {
    assert.throws(() => parseManagementTrust(payload), /Invalid management trust/);
  }
});

test("fetches trust from the console origin without cache or redirects", async () => {
  const { signal } = new AbortController();
  const trust = await fetchManagementTrust(signal, async (path, options) => {
    assert.equal(path, "/api/management/trust");
    assert.deepEqual(options, {
      method: "GET",
      mode: "same-origin",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    return Response.json(configured);
  });
  assert.deepEqual(trust, configured);
});

test("treats old or inaccessible endpoints as unavailable without reading the body", async () => {
  const { signal } = new AbortController();
  for (const status of [401, 403, 404]) {
    const response = new Response("not a trust response", { status });
    assert.equal(await fetchManagementTrust(signal, async () => response), null);
    assert.equal(response.bodyUsed, false);
  }
});

test("rejects HTTP failures, non-JSON responses, and malformed trust payloads", async () => {
  const { signal } = new AbortController();
  for (const response of [
    new Response("server error", { status: 500 }),
    new Response("<html></html>", { headers: { "content-type": "text/html" } }),
    new Response("{", { headers: { "content-type": "application/json" } }),
    Response.json({}),
  ]) {
    await assert.rejects(fetchManagementTrust(signal, async () => response));
  }
});

test("propagates request cancellation", async () => {
  const controller = new AbortController();
  const result = fetchManagementTrust(controller.signal, async (_path, options) => {
    const { signal } = options!;
    return new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
  });
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
});
