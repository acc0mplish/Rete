import assert from "node:assert/strict";
import test from "node:test";
import { relayCompatibility, type RelayCompatibilityObservation } from "../src/lib/relay-compatibility.ts";
import { connectionReadiness } from "../src/lib/relay-diagnostics.ts";

const complete = {
  tcpOnlyRequested: true, controller: "supported", host: "supported", server: "supported",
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

test("controller, host and server each require separate positive evidence", () => {
  const support = [undefined, "supported", "unsupported"] as const;
  for (const controller of support) {
    for (const host of support) {
      for (const server of support) {
        const observation = { ...complete, device: "supported", controller, host, server } as const;
        const reasons = [
          controller === "unsupported" && "controller-unsupported",
          host === "unsupported" && "host-unsupported",
          server === "unsupported" && "server-unsupported",
        ].filter(Boolean);
        const expected = reasons.length > 0
          ? { verdict: "denied", reasons }
          : controller === undefined || host === undefined || server === undefined
            ? { verdict: "unknown", reasons: ["evidence-missing"] }
            : { verdict: "review-required", reasons: ["spec-review-required"] };
        assert.deepEqual(relayCompatibility(observation), expected, JSON.stringify(observation));
      }
    }
  }
});

test("legacy device denial still applies with complete role evidence", () => {
  assert.deepEqual(relayCompatibility({ ...complete, device: "unsupported" }), {
    verdict: "denied", reasons: ["device-unsupported"],
  });
});

test("independent failures use fixed reasons even with incomplete evidence", () => {
  assert.deepEqual(relayCompatibility({
    tcpOnlyRequested: true, routeScope: "public", device: "unsupported",
    controller: "unsupported", host: "unsupported", server: "unsupported",
    version: "incompatible", trust: "expired", authentication: "failed",
  }), {
    verdict: "denied",
    reasons: [
      "policy-denied", "device-unsupported", "controller-unsupported", "host-unsupported",
      "server-unsupported", "version-incompatible", "trust-expired", "authentication-failed",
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
