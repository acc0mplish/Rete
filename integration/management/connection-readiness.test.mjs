import assert from "node:assert/strict";
import test from "node:test";
import { measureConnectionReadiness } from "./connection-readiness.mjs";

function assertMeasured(attempt) {
  assert.deepEqual(Object.keys(attempt).sort(), [
    "bytesPerSecond", "connectMs", "failureStage", "roundTripMs",
  ]);
  assert.equal(attempt.failureStage, null);
  assert.ok(Number.isFinite(attempt.connectMs) && attempt.connectMs >= 0);
  assert.ok(Number.isFinite(attempt.roundTripMs) && attempt.roundTripMs > 0);
  assert.ok(Number.isFinite(attempt.bytesPerSecond) && attempt.bytesPerSecond > 0);
}

test("measures the same fixed loopback exchange before and after reconnect", async () => {
  const result = await measureConnectionReadiness();
  assert.deepEqual(Object.keys(result).sort(), [
    "direct", "relayAddress", "relayUdp", "scenario", "source", "webLogin",
  ]);
  assert.equal(result.source, "synthetic-loopback");
  assert.equal(result.scenario, "baseline");
  assert.equal(result.webLogin, "unknown");
  assert.equal(result.relayAddress, "unknown");
  for (const path of [result.relayUdp, result.direct]) {
    assert.deepEqual(Object.keys(path).sort(), ["initial", "reconnect"]);
    assertMeasured(path.initial);
    assertMeasured(path.reconnect);
  }
});

test("dropped relay reconnect replies leave direct evidence independent", async () => {
  const { relayUdp, direct } = await measureConnectionReadiness("relay-reconnect-loss");
  assertMeasured(relayUdp.initial);
  assert.deepEqual(relayUdp.reconnect, {
    failureStage: "response", connectMs: null, roundTripMs: null, bytesPerSecond: null,
  });
  assertMeasured(direct.initial);
  assertMeasured(direct.reconnect);
});

test("rejects arbitrary scenario input without echoing it", async () => {
  await assert.rejects(measureConnectionReadiness({ host: "relay.example" }), {
    name: "RangeError",
    message: "Unsupported loopback scenario",
  });
});
