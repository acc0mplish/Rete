export const exceptionReasons = {
  identity: "기기 식별",
  approval: "승인 대기",
  network: "네트워크",
  installation: "설치",
  other: "기타",
} as const;

export const exceptionRetries = {
  blocked: "조치 필요",
  ready: "재시도 가능",
  scheduled: "재시도 예정",
} as const;
