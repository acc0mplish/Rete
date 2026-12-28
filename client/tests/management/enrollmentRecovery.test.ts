import test from "node:test";
import assert from "node:assert/strict";
import {
  enrollmentRecovery,
  type EnrollmentOperation,
} from "../../src/components/management/enrollmentRecovery.ts";

const cases = {
  approve: { label: "사전 승인", read: "다시 조회", checks: [/상태/, /변경자/] },
  revoke: { label: "철회", read: "다시 조회", checks: [/상태/, /변경자/] },
  challenge: {
    label: "질문 생성",
    read: "공개키 서명 확인 영역의 ‘다시 조회’",
    checks: [/질문 상태/, /대기 중.*만료 시각/, /기록이 없어도.*단정할 수 없/, /기존 질문.*대체/],
  },
  verify: {
    label: "서명 확인",
    read: "공개키 서명 확인 영역의 ‘다시 조회’",
    checks: [/서명 확인 상태/],
  },
  save: { label: "예외 저장", read: "갱신", checks: [/담당자/, /사유/, /준비 상태/] },
  clear: { label: "예외 해제", read: "갱신", checks: [/해제 (여부|상태)|해제되어 있는지/] },
} satisfies Record<EnrollmentOperation, { label: string; read: string; checks: RegExp[] }>;

for (const operation of Object.keys(cases) as EnrollmentOperation[]) {
  const { label, read, checks } = cases[operation];

  test(`${operation} directs the operator to read before resending`, () => {
    const message = enrollmentRecovery(operation, false);

    assert.ok(message.includes(label));
    assert.match(message, /결과를 확인할 수 없/);
    assert.match(message, /다시 전송하지 말고/);
    assert.ok(message.includes(read));
  });

  test(`${operation} explains what to compare without confirming the earlier request`, () => {
    const message = enrollmentRecovery(operation, true);

    assert.ok(message.includes(label));
    for (const check of checks) assert.match(message, check);
    assert.match(message, /성공 여부.*(?:단정|확인|판단|알)할 수 없/);
  });
}
