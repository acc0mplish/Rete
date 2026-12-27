const WARNING_WINDOW_MS = 300_000;

export function expiryDelay(deadline: number, now: number): { warning: boolean; delay: number } {
  const remaining = deadline - now;
  if (!Number.isFinite(remaining) || remaining <= 0) return { warning: false, delay: 0 };
  if (remaining <= WARNING_WINDOW_MS) return { warning: true, delay: remaining };
  return { warning: false, delay: remaining - WARNING_WINDOW_MS };
}
