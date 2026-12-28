export const featureComparisonReasons = {
  missing: "직전 빌드 근거 미확인",
  gap: "보고 순번이 연속되지 않음",
  clock: "수신 시각 확인 필요",
  changed: "운영체제 또는 버전 변경",
  profile: "프로필 변경",
  inconsistent: "기능 보고 근거 불일치",
} as const;
