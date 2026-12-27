import type { AssignmentGap, FeatureId, FeatureStatus, PolicyReport, ReportMode } from "./contracts.ts";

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
  "clipboard.text-image:allow": "클립보드 · 허용",
  "clipboard.text-image:approval_required": "클립보드 · 승인 필요",
  "clipboard.text-image:deny": "클립보드 · 차단",
  "clipboard.text-image:unknown": "클립보드 · 미확인",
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
