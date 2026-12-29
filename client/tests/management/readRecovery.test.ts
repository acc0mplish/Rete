import assert from "node:assert/strict";
import { test } from "node:test";
import { readRecovery } from "../../src/components/management/readRecovery.ts";

test("expired reads advise restarting from the first page despite an invalid query", () => {
  for (const editable of [true, false]) {
    const guidance = readRecovery("invalid-query", true, editable);
    assert.match(guidance, /첫 페이지/);
    assert.doesNotMatch(guidance, /조회 조건|기기 목록/);
  }
});

test("invalid queries advise correcting editable filters by default", () => {
  assert.match(readRecovery("invalid-query", false), /조회 조건/);
});

test("invalid queries with fixed filters advise reselecting from the device list", () => {
  const guidance = readRecovery("invalid-query", false, false);
  assert.match(guidance, /기기 목록/);
  assert.doesNotMatch(guidance, /조회 조건/);
});

test("unavailable reads advise retrying later", () => {
  assert.match(readRecovery("unavailable", false), /잠시 후/);
});

test("unknown codes advise retrying later without exposing the code", () => {
  const code = "unexpected-read-error";
  const guidance = readRecovery(code, false);
  assert.match(guidance, /잠시 후/);
  assert.ok(!guidance.includes(code));
});
