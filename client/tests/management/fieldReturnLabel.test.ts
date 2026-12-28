import test from "node:test";
import assert from "node:assert/strict";
import { fieldReturnLabel } from "../../src/components/management/fieldReturnLabel.ts";

test("fieldReturnLabel returns the accepted label for the first report after resume", () => {
  assert.equal(fieldReturnLabel(true), "재개 후 첫 보고 수락");
});

test("fieldReturnLabel returns the waiting label for the first report after resume", () => {
  assert.equal(fieldReturnLabel(false), "재개 후 첫 보고 대기");
});
