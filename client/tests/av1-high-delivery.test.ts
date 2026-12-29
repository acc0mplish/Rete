import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryTrace } from "./browser/av1-high-delivery.js";

test("AV1 High delivery selects a fresh encoder report or the existing SDR codec", () => {
  const sdr = (step: string, reason: string) => ({ step, mode: "sdr", reason, codec: "h264" });
  const color = (step: string) => ({ step, mode: "color", reason: null, codec: "av1High" });
  assert.deepEqual(deliveryTrace(), [
    sdr("unsupported-host", "hostMissing"),
    sdr("unsupported-decoder", "decoder"),
    color("color"),
    sdr("lost-support", "hostMissing"),
    sdr("restored-with-old-responses", "selectAgain"),
    sdr("fresh-selection-with-old-responses", "requestPending"),
    color("color-after-reselection"),
    sdr("congested", "congested"),
    sdr("clear-with-old-responses", "selectAgain"),
    sdr("sdr-encoder-report", "otherEncoder"),
    color("color-after-congestion"),
    sdr("revoked", "policyDenied"),
    sdr("policy-restored-with-old-responses", "selectAgain"),
    color("color-after-policy-reselection"),
  ]);
});
