import type { InventoryError } from "./contracts.ts";

export function groupReadFailure(error: InventoryError): string {
  switch (error.status) {
    case 400:
      return error.code === "cursor-expired"
        ? "조회 범위가 만료되었습니다. 그룹 필터를 다시 적용해 첫 페이지부터 조회하세요."
        : "그룹 필터를 확인하고, 기기 ID를 입력했다면 올바른지 확인한 뒤 다시 조회하세요.";
    case 401:
      return "다시 로그인한 뒤 그룹을 조회하세요.";
    case 403:
      return "조직 관리자에게 조직 멤버십과 그룹 조회 권한을 확인해 달라고 요청하세요.";
    case 404:
      return "그룹 목록을 새로고침하고 조회할 그룹을 다시 선택하세요.";
    default:
      return "잠시 후 같은 그룹 필터로 다시 조회하세요.";
  }
}
