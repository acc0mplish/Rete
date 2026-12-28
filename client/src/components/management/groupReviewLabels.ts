import type { GroupReviewKey } from "./groupReview.ts";

export const groupReviewLabels: Record<GroupReviewKey, string> = {
  inventoryDown: "자산 조회 설정 수 감소",
  inventoryUp: "자산 조회 설정 수 증가",
  policyDown: "정책 조회 설정 수 감소",
  policyUp: "정책 조회 설정 수 증가",
  watchesDown: "보고 확인 작업 조회 설정 수 감소",
  watchesUp: "보고 확인 작업 조회 설정 수 증가",
  equal: "그룹 변경 · 설정 수 동일",
  unchanged: "그룹 변경 없음",
  shares: "팀 주소록 공유 해제 예정",
};
