import test from "node:test";
import assert from "node:assert/strict";
import type { InventoryError } from "../../src/components/management/contracts.ts";
import { groupReadFailure } from "../../src/components/management/groupReadFailure.ts";

const cases = [
  [
    { status: 400, code: "invalid-query" },
    "그룹 필터를 확인하고, 기기 ID를 입력했다면 올바른지 확인한 뒤 다시 조회하세요.",
  ],
  [
    { status: 400, code: "cursor-expired" },
    "조회 범위가 만료되었습니다. 그룹 필터를 다시 적용해 첫 페이지부터 조회하세요.",
  ],
  [{ status: 401, code: "unauthenticated" }, "다시 로그인한 뒤 그룹을 조회하세요."],
  [
    { status: 403, code: "forbidden" },
    "조직 관리자에게 조직 멤버십과 그룹 조회 권한을 확인해 달라고 요청하세요.",
  ],
  [
    { status: 403, code: "no-membership" },
    "조직 관리자에게 조직 멤버십과 그룹 조회 권한을 확인해 달라고 요청하세요.",
  ],
  [{ status: 404, code: "not-found" }, "그룹 목록을 새로고침하고 조회할 그룹을 다시 선택하세요."],
  [{ status: 503, code: "unavailable" }, "잠시 후 같은 그룹 필터로 다시 조회하세요."],
  [
    { status: 503, code: "unavailable", policyMismatch: true },
    "잠시 후 같은 그룹 필터로 다시 조회하세요.",
  ],
] as const satisfies readonly (readonly [InventoryError, string])[];

for (const [error, expected] of cases) {
  const variant = "policyMismatch" in error ? " with policy mismatch" : "";
  test(`groupReadFailure handles ${error.status} ${error.code}${variant}`, () => {
    assert.equal(groupReadFailure(error), expected);
  });
}
