import assert from "node:assert/strict";
import { test } from "node:test";
import { groupReadFailure } from "../../src/components/management/groupReadFailure.ts";
import { readRecovery } from "../../src/components/management/readRecovery.ts";
import { moduleMsgKeys, moduleText } from "../../src/lib/module-i18n.ts";
import { koModuleStrings } from "../../src/locales/ko.ts";

test("management and module dictionaries have the same keys in both locales", () => {
  assert.deepEqual(Object.keys(koModuleStrings).sort(), [...moduleMsgKeys()].sort());
  for (const key of moduleMsgKeys()) {
    for (const lang of ["en", "ko"] as const) {
      const copy = moduleText(key, lang);
      assert.ok(copy.trim(), key);
      assert.notEqual(copy, key);
      assert.doesNotMatch(copy, /\{\w+\}/, key);
    }
  }
});

test("trust read failures distinguish retry from asking an administrator", () => {
  for (const [lang, connection, access] of [
    ["en", /connection to the management server/, /organization administrator.*account can view it/],
    ["ko", /관리 서버에 연결/, /조회 권한.*조직 관리자에게 확인/],
  ] as const) {
    const retry = moduleText("managementTrust.retry", lang);
    const failure = moduleText("managementTrust.error", lang);
    const unavailable = moduleText("managementTrust.unavailable", lang);
    assert.match(failure, connection);
    assert.ok(failure.includes(retry));
    assert.match(unavailable, access);
    assert.ok(!unavailable.includes(retry));
  }
});

test("organization read recovery points to actions for the actual failure", () => {
  assert.match(groupReadFailure({ status: 401, code: "unauthenticated" }), /다시 로그인한 뒤 그룹을 조회/);
  assert.match(groupReadFailure({ status: 403, code: "forbidden" }), /조직 관리자.*그룹 조회 권한/);
  assert.match(groupReadFailure({ status: 404, code: "not-found" }), /그룹 목록을 새로고침.*다시 선택/);
  assert.match(readRecovery("cursor-expired", true), /첫 페이지부터 다시 조회/);
  assert.match(readRecovery("invalid-query", false, false), /기기 목록에서 대상을 다시 선택/);
});
