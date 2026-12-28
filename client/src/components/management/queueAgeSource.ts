export function queueAgeSource(shared: boolean): string {
  return shared ? "관리자 공유 관측" : "이 화면의 관측";
}
