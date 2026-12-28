function serverTime(value: string): number {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return NaN;
  const canonical = new Date(time).toISOString();
  return canonical === value || canonical.replace(/\.000Z$/, "Z") === value ? time : NaN;
}

export function recoveryInterval(from: string, to: string): string {
  const elapsed = serverTime(to) - serverTime(from);
  if (!Number.isSafeInteger(elapsed) || elapsed < 0) return "미확인";

  const seconds = Math.floor(elapsed / 1000);
  const fraction = String(elapsed % 1000).padStart(3, "0").replace(/0+$/, "");
  return fraction ? `${seconds}.${fraction}초` : `${seconds}초`;
}
