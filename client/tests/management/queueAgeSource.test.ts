import test from "node:test";
import assert from "node:assert/strict";
import { queueAgeSource } from "../../src/components/management/queueAgeSource.ts";

test("queueAgeSource returns the shared admin observation label when shared", () => {
  assert.equal(queueAgeSource(true), "관리자 공유 관측");
});

test("queueAgeSource returns the screen-local observation label when not shared", () => {
  assert.equal(queueAgeSource(false), "이 화면의 관측");
});
