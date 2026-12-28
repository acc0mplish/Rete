import type { AssignmentGap, CertificateState, DesktopChange, FeatureId, FeatureStatus, PolicyReport, PreflightChange, ReportMode } from "./contracts.ts";

export const FEATURE_LABELS: Readonly<Record<FeatureId, string>> = {
  terminal: "터미널",
  "clipboard.text-image": "클립보드 텍스트·이미지",
  "core.host": "호스트",
};
export const FEATURE_STATUS_LABELS: Readonly<Record<FeatureStatus, string>> = {
  available: "사용 가능으로 보고됨",
  "not-included": "빌드 미포함",
  "policy-blocked": "정책 차단",
  "permission-required": "현장 권한 필요",
  "not-applicable": "해당 없음",
  unknown: "미보고",
};

export const POLICY_REPORT_LABELS: Readonly<Record<PolicyReport, string>> = {
  "terminal:allow": "터미널 · 허용",
  "terminal:approval_required": "터미널 · 승인 필요",
  "terminal:deny": "터미널 · 차단",
  "terminal:unknown": "터미널 · 미확인",
  "terminal:lower": "터미널 · 버전 하락",
  "terminal:changed": "터미널 · 동일 버전 유효값 변경",
  "terminal:incomparable": "터미널 · 비교 불가",
  "clipboard.text-image:allow": "클립보드 · 허용",
  "clipboard.text-image:approval_required": "클립보드 · 승인 필요",
  "clipboard.text-image:deny": "클립보드 · 차단",
  "clipboard.text-image:unknown": "클립보드 · 미확인",
  "clipboard.text-image:lower": "클립보드 · 버전 하락",
  "clipboard.text-image:changed": "클립보드 · 동일 버전 유효값 변경",
  "clipboard.text-image:incomparable": "클립보드 · 비교 불가",
  "terminal:same": "터미널 · 로컬·유효값 일치",
  "terminal:different": "터미널 · 로컬·유효값 차이",
  "terminal:unverified": "터미널 · 로컬·유효값 대조 미확인",
  "clipboard.text-image:same": "클립보드 · 로컬·유효값 일치",
  "clipboard.text-image:different": "클립보드 · 로컬·유효값 차이",
  "clipboard.text-image:unverified": "클립보드 · 로컬·유효값 대조 미확인",
};

export const ASSIGNMENT_GAP_OPTIONS = [
  ["group", "그룹 미배정"],
  ["owner", "담당자 미배정"],
  ["tags", "태그 없음"],
  ["any", "하나 이상 미배정"],
] as const satisfies readonly (readonly [AssignmentGap, string])[];

export const REPORT_MODE_LABELS: Readonly<Record<ReportMode, string>> = {
  accepting: "수락 중",
  suspended: "정지",
};

export const DESKTOP_CHANGE_LABELS: Readonly<Record<DesktopChange, string>> = {
  version: "버전 변경",
  profile: "프로필 변경",
  terminal: "터미널 제외 설정 변경",
  microphone: "마이크 제외 설정 변경",
  incomparable: "비교 불가",
};

export const CERTIFICATE_STATE_LABELS: Readonly<Record<CertificateState, string>> = {
  expired: "만료",
  soon: "30일 이내 만료 예정",
  later: "30일 초과",
  unknown: "시간 확인 필요",
  missing: "미수집",
};

export const PREFLIGHT_CHANGE_LABELS: Readonly<Record<PreflightChange, string>> = {
  space: "설치 공간 변화",
  windows: "Windows 점검 변화",
  macos: "macOS 권한 변화",
  linux: "Linux 세션·권한 변화",
  restart: "macOS 재실행 필요",
  incomparable: "비교 불가",
};
