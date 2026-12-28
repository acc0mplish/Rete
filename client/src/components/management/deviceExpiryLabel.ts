export function deviceExpiryLabel(soon: boolean): string {
  return soon ? "조회 시점 15분 내 만료" : "조회 시점 15분 초과";
}
