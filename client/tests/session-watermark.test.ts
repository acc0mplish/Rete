import assert from "node:assert/strict";
import { test } from "node:test";
import { watermarkStatusText, type WatermarkStatusCode } from "../src/lib/session-watermark.ts";

test("success copy describes only the synthetic preview in both languages", () => {
  assert.deepEqual(watermarkStatusText("applied", "en"), {
    message: "The trace number was applied to the synthetic frame.",
    refusal: undefined,
  });
  assert.deepEqual(watermarkStatusText("applied", "ko"), {
    message: "합성 프레임에 추적 번호를 표시했습니다.",
    refusal: undefined,
  });
  assert.equal(watermarkStatusText("ready", "en").refusal, undefined);
  assert.equal(watermarkStatusText("inactive", "ko").refusal, undefined);
});

test("blocked states explain distinct reasons and refuse unsafe alternatives", () => {
  const blocked: WatermarkStatusCode[] = [
    "unknownPolicy", "runtimeOptInRequired", "untrustedSource", "unsupportedFormat",
    "hardwareOnly", "captureProtectionUnavailable", "missingApproval", "invalidLayout",
    "insufficientSpace", "nonOpaqueTile",
  ];
  for (const language of ["en", "ko"] as const) {
    const copy = blocked.map((status) => watermarkStatusText(status, language));
    assert.equal(new Set(copy.map(({ message }) => message)).size, blocked.length);
    for (const { refusal } of copy) {
      assert.match(refusal ?? "", language === "en"
        ? /Viewer overlays.*required watermark.*OS permission changes/
        : /시청자 측 오버레이.*필수 워터마크.*OS 권한 변경/);
    }
  }
});
