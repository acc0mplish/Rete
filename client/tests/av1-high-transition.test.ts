import assert from "node:assert/strict";
import { test } from "node:test";
import type { Codec } from "../src/lib/api.ts";
import { createAv1HighTransition, type TransitionEvidence } from "../src/lib/av1-high-transition.ts";
import { resolveQuality } from "../src/lib/connection-profile.ts";
import { COLOR_MODE_TIER } from "../src/lib/color-mode.ts";
const access = {
  feature: "1", profile: "controller", ownersEnabled: true,
  runtimeEligible: true, policy: "allow", tier: COLOR_MODE_TIER,
};
const both: Codec[] = ["av1High", "h264"];
function scene(overrides = {}) {
  const model = createAv1HighTransition(7, { ...access, ...overrides });
  let sequence = 0;
  function send(sample: TransitionEvidence) {
    model.sample({ ...sample, connection: 7, sequence: ++sequence });
  }
  return { ...model, send };
}
test("compile, runtime, policy and free tier precede capability", () => {
  const checks = [
    [{ feature: undefined }, "buildExcluded"],
    [{ profile: "agent" }, "buildExcluded"],
    [{ ownersEnabled: false }, "runtimeDisabled"],
    [{ runtimeEligible: false }, "runtimeDisabled"],
    [{ policy: "pending" }, "policyDenied"],
    [{ tier: "paid" }, "entitlement"],
    [{}, "hostPending"],
  ] as const;
  for (const [patch, reason] of checks) {
    const model = scene(patch);
    model.send({ kind: "support", decoders: both });
    assert.equal(model.select(true), null);
    assert.equal(model.status().reason, reason);
    assert.equal(model.status().mode, "sdr");
  }
});
test("mixed capability retains the existing SDR codec order and RIV fallback", () => {
  const model = scene();
  model.select(true);
  for (const [decoders, host, codec, reason] of [
    [both, undefined, "h264", "hostPending"],
    [both, ["av1", "h264"], "h264", "hostMissing"],
    [["av1", "h264"], ["av1High", "av1", "h264"], "av1", "decoder"],
    [["av1High", "h264", "riv"], ["riv"], "riv", "hostMissing"],
    [both, ["av1"], null, "hostMissing"],
  ] as const) {
    model.send({ kind: "support", decoders, host });
    assert.equal(model.status().reason, reason);
    assert.equal(model.status().fallbackCodec, codec);
  }
});
test("selection, support, approval and encoder report are independent", () => {
  const model = scene();
  model.send({ kind: "support", decoders: both, host: both });
  assert.equal(model.select(true), null);
  assert.equal(model.status().reason, "bandwidthPending");
  model.send({ kind: "bandwidth", value: "clear" });
  assert.equal(model.status().reason, "selectAgain");
  const attempt = model.select(true);
  assert.ok(attempt);
  model.send({ kind: "report", attempt, codec: "av1High" });
  assert.equal(model.status().reason, "requestPending");
  model.send({ kind: "approval", attempt, codec: "h264" });
  assert.equal(model.status().reason, "otherRequest");
  model.send({ kind: "approval", attempt, codec: "av1High" });
  assert.equal(model.status().reason, "reportPending");
  model.send({ kind: "report", attempt, codec: "h264" });
  assert.equal(model.status().reason, "otherEncoder");
  model.send({ kind: "report", attempt, codec: "av1High" });
  assert.equal(model.status().mode, "color");
});
test("repeated congestion, support loss and late samples require a fresh selection", () => {
  const model = scene();
  model.send({ kind: "support", decoders: both, host: both });
  model.send({ kind: "bandwidth", value: "clear" });
  for (let cycle = 0; cycle < 3; cycle++) {
    const attempt = model.select(true);
    assert.ok(attempt);
    model.send({ kind: "approval", attempt, codec: "av1High" });
    model.send({ kind: "report", attempt, codec: "av1High" });
    assert.equal(model.status().mode, "color");
    model.send({ kind: "bandwidth", value: "congested" });
    model.sample({ kind: "bandwidth", connection: 7, sequence: 2, value: "clear" });
    assert.equal(model.status().reason, "congested");
    assert.equal(model.status().fallbackCodec, "h264");
    model.send({ kind: "bandwidth", value: "clear" });
    model.send({ kind: "approval", attempt, codec: "av1High" });
    model.send({ kind: "report", attempt, codec: "av1High" });
    assert.equal(model.status().reason, "selectAgain");
    assert.equal(model.status().diagnostic.encoderCodec, null);
  }
  const attempt = model.select(true);
  assert.ok(attempt);
  model.sample({ kind: "approval", connection: 8, sequence: 1000, attempt, codec: "av1High" });
  assert.equal(model.status().reason, "requestPending");
  model.send({ kind: "support", decoders: both, host: ["h264"] });
  assert.equal(model.status().reason, "hostMissing");
  model.send({ kind: "support", decoders: both, host: both });
  assert.equal(model.status().reason, "selectAgain");
  model.select(false);
  assert.equal(model.status().reason, "selection");
});
for (const loss of [
  { kind: "bandwidth", value: "congested" },
  { kind: "support", decoders: both, host: ["h264"] },
  { kind: "support", decoders: ["h264"], host: both },
] as const) {
  test(`late ${JSON.stringify(loss)} invalidates only the affected selection`, () => {
    const model = scene();
    const sample = (sequence: number, event: TransitionEvidence) => model.sample({ ...event, connection: 7, sequence });
    const support = { kind: "support", decoders: both, host: both } as const;
    const clear = { kind: "bandwidth", value: "clear" } as const;
    sample(1, loss.kind === "support" ? support : clear);
    sample(3, loss.kind === "support" ? clear : support);
    const attempt = model.select(true)!;
    sample(4, loss.kind === "support" ? support : clear);
    sample(5, { kind: "approval", attempt, codec: "av1High" });
    sample(6, { kind: "report", attempt, codec: "av1High" });
    assert.equal(model.status().mode, "color");
    sample(2, loss);
    assert.equal(model.status().reason, "selectAgain");
    assert.equal(model.status().diagnostic.encoderCodec, null);
    const fresh = model.select(true)!;
    sample(1, loss.kind === "support" ? support : clear);
    sample(7, { kind: "approval", attempt: fresh, codec: "av1High" });
    sample(99, { kind: "report", attempt, codec: "h264" });
    sample(8, { kind: "report", attempt: fresh, codec: "av1High" });
    sample(2, loss);
    assert.equal(model.status().mode, "color");
  });
}
for (const earlyCodec of both) {
  test(`pre-approval ${earlyCodec} report blocks older and repeated encoder proof`, () => {
    const model = scene();
    model.send({ kind: "support", decoders: both, host: both });
    model.send({ kind: "bandwidth", value: "clear" });
    const attempt = model.select(true);
    assert.ok(attempt);
    const report = (sequence: number, codec: Codec) =>
      model.sample({ kind: "report", connection: 7, attempt, sequence, codec });
    report(6, earlyCodec);
    assert.equal(model.status().reason, "requestPending");
    model.sample({ kind: "approval", connection: 7, attempt, sequence: 4, codec: "av1High" });
    for (const sequence of [5, 6]) {
      report(sequence, "av1High");
      assert.equal(model.status().mode, "sdr");
      assert.equal(model.status().reason, "reportPending");
      assert.equal(model.status().diagnostic.encoderCodec, null);
    }
    report(7, "av1High");
    assert.equal(model.status().mode, "color");
  });
}
test("saved AV1 High stays ineligible for the existing initial-quality path", () => {
  const fallback = { codec: "h264" as const, fps: 30, bitrateKbps: 5000, maxShort: 1080, adaptive: true };
  assert.deepEqual(resolveQuality({
    fallback, decoders: both, useSaved: true, saved: { ...fallback, codec: "av1High" },
  }), { source: "global", quality: fallback, stale: true });
});
for (const [sequence, codec] of [[6, "h264"], [5, "av1High"]] as const) {
  test(`delayed downgrade revokes approval after report ${sequence}`, () => {
    const model = scene();
    model.send({ kind: "support", decoders: both, host: both });
    model.send({ kind: "bandwidth", value: "clear" });
    const attempt = model.select(true)!;
    const send = (kind: "approval" | "report", sequence: number, codec: Codec) =>
      model.sample({ kind, connection: 7, attempt, sequence, codec });
    send("approval", 3, "av1High");
    send("report", sequence, codec);
    assert.equal(model.status().mode, codec === "av1High" ? "color" : "sdr");
    send("approval", sequence - 1, "h264");
    assert.equal(model.status().reason, "otherRequest");
    send("approval", 3, "av1High");
    send("report", 7, "av1High");
    assert.equal(model.status().mode, "sdr");
    send("approval", 9, "av1High");
    send("report", 8, "av1High");
    assert.equal(model.status().reason, "reportPending");
    send("report", 10, "av1High");
    assert.equal(model.status().mode, "color");
  });
}

test("only live post-selection evidence can activate color", () => {
  const model = scene();
  model.sample({ connection: 7, sequence: 10, kind: "support", decoders: both, host: both });
  model.sample({ connection: 7, sequence: 11, kind: "bandwidth", value: "clear" });
  const attempt = model.select(true)!;
  const send = (kind: "approval" | "report", sequence: number) =>
    model.sample({ connection: 7, attempt, sequence, kind, codec: "av1High" });
  send("approval", 3);
  send("report", 4);
  assert.equal(model.status().reason, "requestPending");
  send("approval", 12);
  send("report", 11);
  assert.equal(model.status().mode, "sdr");
  send("report", 13);
  assert.equal(model.status().mode, "color");
});
