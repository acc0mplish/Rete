import assert from "node:assert/strict";
import { test } from "node:test";
import { describeWatermarkStatus, type WatermarkStatusCode } from "../src/lib/watermark-status.ts";

test("localized unavailable states retain distinct reasons and withhold every sample", () => {
  const blocked: WatermarkStatusCode[] = [
    "unknownPolicy", "runtimeOptInRequired", "untrustedSource", "unsupportedFormat",
    "hardwareOnly", "captureProtectionUnavailable", "missingApproval", "invalidLayout",
    "insufficientSpace", "nonOpaqueTile", "entitlementRequired", "unsupportedSource",
    "hostCapabilityUnavailable", "viewerCapabilityUnavailable",
  ];
  for (const [language, withheld] of [
    ["en", "Screen, recording, and recognition samples were withheld."],
    ["ko", "화면, 녹화, 인식 표본을 제공하지 않았습니다."],
  ] as const) {
    const messages = blocked.map((code) => {
      const status = describeWatermarkStatus(code, language);
      assert.equal(status.blocked, true);
      assert.equal(status.withheld, withheld);
      return status.message;
    });
    assert.equal(new Set(messages).size, blocked.length);
    assert.equal(describeWatermarkStatus("inactive", language).withheld, withheld);
    for (const code of ["ready", "applied"] as const) {
      const status = describeWatermarkStatus(code, language);
      assert.equal(status.blocked, false);
      assert.equal(status.withheld, undefined);
    }
  }
});
