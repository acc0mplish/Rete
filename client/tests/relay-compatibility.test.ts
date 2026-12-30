import assert from "node:assert/strict";
import test from "node:test";
import { relayCompatibility, type RelayCompatibilityObservation } from "../src/lib/relay-compatibility.ts";
import { connectionReadiness } from "../src/lib/relay-diagnostics.ts";

const complete = {
  tcpOnlyRequested: true, device: "supported", server: "supported",
  privateOnly: true, routeScope: "private", version: "compatible",
  trust: "verified", authentication: "verified",
} satisfies RelayCompatibilityObservation;

test("TCP-only relay stays unavailable even with complete compatibility evidence", () => {
  assert.deepEqual(relayCompatibility(complete), {
    verdict: "review-required", reasons: ["spec-review-required"],
  });
  assert.deepEqual(relayCompatibility({ ...complete, tcpOnlyRequested: false }), {
    verdict: "not-requested", reasons: [],
  });
  for (const field of Object.keys(complete)) {
    assert.deepEqual(relayCompatibility({ ...complete, [field]: undefined }), {
      verdict: "unknown", reasons: ["evidence-missing"],
    }, field);
  }
});

test("independent failures use fixed reasons even with incomplete evidence", () => {
  assert.deepEqual(relayCompatibility({
    tcpOnlyRequested: true, routeScope: "public", device: "unsupported", server: "unsupported",
    version: "incompatible", trust: "expired", authentication: "failed",
  }), {
    verdict: "denied",
    reasons: [
      "policy-denied", "device-unsupported", "server-unsupported", "version-incompatible",
      "trust-expired", "authentication-failed",
    ],
  });
});

test("management HTTPS and current UDP or direct success do not establish TCP compatibility", () => {
  const current = { webLogin: "ready", relay: { outcome: "ready" }, direct: "ready" } as const;
  const readiness = connectionReadiness({ ...current, compatibility: { tcpOnlyRequested: true } });
  assert.deepEqual(readiness, {
    ...connectionReadiness(current),
    compatibility: { verdict: "unknown", reasons: ["evidence-missing"] },
  });
});

test("current relay failures override positive evidence and preserve explicit trust expiry", () => {
  assert.deepEqual(connectionReadiness({
    relay: { problem: { kind: "incompatible", server: 1, client: 2 }, outcome: "authentication" },
    compatibility: complete,
  }).compatibility, {
    verdict: "denied", reasons: ["version-incompatible", "authentication-failed"],
  });
  const relay = { problem: { kind: "certMismatch" } } as const;
  assert.deepEqual(connectionReadiness({ relay, compatibility: complete }).compatibility, {
    verdict: "denied", reasons: ["trust-mismatch"],
  });
  assert.deepEqual(connectionReadiness({
    relay, compatibility: { ...complete, trust: "expired" },
  }).compatibility, { verdict: "denied", reasons: ["trust-expired"] });
});
