export const macPermissionCopy = {
  en: {
    viewing: {
      passed: "Viewing prerequisite passed.",
      unknown: "Viewing prerequisite unconfirmed.",
      denied: "Viewing prerequisite denied.",
    },
    input: {
      passed: "Remote input prerequisite passed.",
      unknown: "Remote input prerequisite unconfirmed.",
      restricted: "Remote input restricted by viewing-only mode.",
    },
    unknown: "An unconfirmed result does not establish a denial or a need to restart.",
    usage: "Actual screen capture and remote input were not tested.",
    denial: {
      status: "Denied",
      message: "Screen capture was denied.",
      delta: "Current check: denial confirmed.",
      passed: "Previous check: denied. Current check: passed.",
      unknown: "Previous check: denied. Current check: unconfirmed.",
    },
  },
  ko: {
    viewing: {
      passed: "시청에 필요한 권한 점검을 통과했습니다.",
      unknown: "시청에 필요한 권한은 미확인 상태입니다.",
      denied: "시청에 필요한 권한이 거부되었습니다.",
    },
    input: {
      passed: "원격 입력에 필요한 권한 점검을 통과했습니다.",
      unknown: "원격 입력에 필요한 권한은 미확인 상태입니다.",
      restricted: "화면 보기 전용 모드에서 원격 입력이 제한됩니다.",
    },
    unknown: "미확인 결과만으로는 권한 거부 여부나 앱 재실행 필요 여부를 알 수 없습니다.",
    usage: "실제 화면 캡처와 원격 입력은 확인하지 않았습니다.",
    denial: {
      status: "거부됨",
      message: "화면 캡처가 거부되었습니다.",
      delta: "이번 점검에서 거부 확인",
      passed: "직전 점검에서는 거부, 이번 점검은 통과",
      unknown: "직전 점검에서는 거부, 이번 점검은 미확인",
    },
  },
} as const;
