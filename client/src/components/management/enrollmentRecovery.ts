export type EnrollmentOperation = "approve" | "revoke" | "challenge" | "verify" | "save" | "clear";

const recovery = {
  approve: {
    name: "사전 승인",
    button: "‘다시 조회’",
    check: "현재 사전 승인 상태와 변경자를 확인해 주세요.",
  },
  revoke: {
    name: "철회",
    button: "‘다시 조회’",
    check: "현재 철회 상태와 변경자를 확인해 주세요.",
  },
  challenge: {
    name: "질문 생성",
    button: "공개키 서명 확인 영역의 ‘다시 조회’",
    check: "현재 질문 상태를 확인하고, 대기 중이면 만료 시각을 확인해 주세요. 기록이 없어도 만료되었거나 생성되지 않았다고 단정할 수 없습니다. 새 질문을 만들면 기존 질문과 서명 확인 기록이 대체됩니다.",
  },
  verify: {
    name: "서명 확인",
    button: "공개키 서명 확인 영역의 ‘다시 조회’",
    check: "현재 서명 확인 상태를 확인해 주세요.",
  },
  save: {
    name: "예외 저장",
    button: "‘갱신’",
    check: "현재 등록 예외의 담당자, 사유, 재시도 준비 상태를 확인해 주세요.",
  },
  clear: {
    name: "예외 해제",
    button: "‘갱신’",
    check: "현재 등록 예외가 해제되어 있는지 확인해 주세요.",
  },
};

export function enrollmentRecovery(operation: EnrollmentOperation, refreshed: boolean): string {
  const { name, button, check } = recovery[operation];
  if (!refreshed) {
    return `${name} 결과를 확인할 수 없습니다. 다시 전송하지 말고 먼저 ${button} 버튼을 눌러 주세요.`;
  }
  return `${name} 요청 대조 안내. ${check} 현재 기록만으로 이전 요청의 성공 여부를 단정할 수 없습니다.`;
}
