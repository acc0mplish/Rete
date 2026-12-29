export function readRecovery(code: string, expired: boolean, editable = true): string {
  if (expired) return "첫 페이지부터 다시 조회해 주세요.";
  if (code === "invalid-query") {
    return editable
      ? "조회 조건을 수정한 후 다시 조회해 주세요."
      : "기기 목록에서 대상을 다시 선택해 주세요.";
  }
  return "일시적인 오류일 수 있습니다. 연결을 확인하고 잠시 후 다시 시도해 주세요.";
}
