import assert from "node:assert/strict";
import { test } from "node:test";
import { retryLinksLabel } from "../../src/components/management/retryLinksLabel.ts";

test("retryLinksLabel formats 0 retry links", () => {
  assert.equal(retryLinksLabel(0), "후속 재확인 0건");
});

test("retryLinksLabel formats 100 retry links", () => {
  assert.equal(retryLinksLabel(100), "후속 재확인 100건");
});
