import assert from "node:assert/strict";
import test from "node:test";
import { ocrProfileDenial, type OcrProfile } from "../src/lib/ocr-profile.ts";

const approved = {
  enabled: true, organizationAllows: true, licenseAllows: true, localRecognitionAvailable: true,
};
let profile: OcrProfile | undefined;
const source = { current: () => profile, subscribe: () => () => {} };

test("OCR requires each independent approval and reads the current profile", () => {
  profile = approved;
  assert.equal(ocrProfileDenial(false, source), "build");
  assert.equal(ocrProfileDenial(true, source), undefined);
  for (const [field, denial] of [
    ["enabled", "setting"], ["organizationAllows", "organization"],
    ["licenseAllows", "license"], ["localRecognitionAvailable", "local"],
  ] as const) {
    for (const value of [false, undefined, "allow"]) {
      profile = { ...approved, [field]: value };
      assert.equal(ocrProfileDenial(true, source), denial);
    }
    profile = approved;
    assert.equal(ocrProfileDenial(true, source), undefined);
  }
  profile = undefined;
  assert.equal(ocrProfileDenial(true, source), "setting");
  assert.equal(ocrProfileDenial(true, undefined), "setting");
  assert.equal(ocrProfileDenial(true, {
    ...source, current: () => { throw new Error("Unavailable"); },
  }), "setting");
  assert.equal(ocrProfileDenial(false, {
    ...source, current: () => assert.fail("Excluded build read profile"),
  }), "build");
});
