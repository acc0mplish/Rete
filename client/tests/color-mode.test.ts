import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  COLOR_MODE_MODULE, COLOR_MODE_TIER, colorModeAllowed, colorModeStatus, type ColorModeEvidence,
} from "../src/lib/color-mode.ts";

const access = {
  feature: "1",
  policy: "allow",
  profile: "full",
  ownersEnabled: true,
  runtimeEligible: true,
  tier: "free",
};

test("color status is tied to the free candidate with no entitlement", () => {
  const seed = JSON.parse(readFileSync(new URL(
    "../../crates/rete-module/seeds/proposed-candidates.json", import.meta.url,
  ), "utf8"));
  const candidate = seed.candidates.find((entry: { github: number }) => entry.github === 102);
  assert.equal(candidate.status, "candidate");
  assert.equal(candidate.tier, COLOR_MODE_TIER);
  assert.equal(candidate.module.id, COLOR_MODE_MODULE);
  assert.equal(candidate.module.entitlement, null);
});

test("color status requires opt-in, explicit policy, owners, runtime and free tier", () => {
  assert.equal(colorModeAllowed(access), true);
  assert.equal(colorModeAllowed({ ...access, profile: "controller" }), true);
  for (const patch of [
    { feature: undefined }, { feature: "0" }, { feature: true },
    { policy: undefined }, { policy: "deny" }, { policy: true },
    { profile: "host" }, { profile: "test-no-terminal" },
    { ownersEnabled: false }, { runtimeEligible: false },
    { tier: undefined }, { tier: "paid" },
  ]) {
    assert.equal(colorModeAllowed({ ...access, ...patch }), false, JSON.stringify(patch));
  }
});

const ready: ColorModeEvidence = {
  selectedCodec: "av1High",
  connection: 1,
  hasDecoder: true,
  hostCodecs: ["av1High"],
  requestedCodec: "av1High",
  encoderCodec: "av1High",
};

test("selected, requested and reported codecs remain independent during a switch", () => {
  assert.deepEqual(colorModeStatus(ready), {
    selected: true, requested: "av1High", reported: "av1High", host: true, reason: null,
  });
  assert.deepEqual(colorModeStatus({ ...ready, encoderCodec: "h264" }), {
    selected: true, requested: "av1High", reported: "h264", host: true, reason: "otherEncoder",
  });
  assert.deepEqual(colorModeStatus({ ...ready, selectedCodec: "av1", requestedCodec: "av1" }), {
    selected: false, requested: "av1", reported: "av1High", host: true, reason: null,
  });
});

test("missing capability reports, explicit lack of support and report delay differ", () => {
  const cases = [
    [{ hasDecoder: false }, "decoder"],
    [{ hostCodecs: undefined }, "hostPending"],
    [{ hostCodecs: [] }, "hostMissing"],
    [{ requestedCodec: null }, "requestPending"],
    [{ requestedCodec: "av1" }, "otherRequest"],
    [{ encoderCodec: null }, "reportPending"],
  ] as const;
  for (const [patch, reason] of cases) {
    assert.equal(colorModeStatus({ ...ready, ...patch }).reason, reason);
  }
});

test("disconnect suppresses previous reports and a replacement waits for its encoder", () => {
  assert.deepEqual(colorModeStatus({ ...ready, connection: null }), {
    selected: true, requested: null, reported: null, host: null, reason: "connection",
  });
  assert.deepEqual(colorModeStatus({ ...ready, connection: 2, encoderCodec: null }), {
    selected: true, requested: "av1High", reported: null, host: true, reason: "reportPending",
  });
});
