export function createLoginDeadline(now, mono, durationMs) {
  const validDuration = Number.isFinite(durationMs) && durationMs > 0;
  const expires = Number.isFinite(now) && validDuration ? now + durationMs : NaN;
  let monotonicExpiry = Number.isFinite(mono) && validDuration ? mono + durationMs : NaN;
  let previousMonotonic = mono;
  let expired = !Number.isFinite(expires) || !Number.isFinite(monotonicExpiry) || mono < 0;

  return {
    expires,
    active(wall, monotonic) {
      if (expired) return false;
      if (!Number.isFinite(wall) || !Number.isFinite(monotonic) ||
          monotonic < previousMonotonic || wall >= expires || monotonic >= monotonicExpiry) {
        expired = true;
        return false;
      }

      previousMonotonic = monotonic;
      monotonicExpiry = Math.min(monotonicExpiry, monotonic + (expires - wall));
      return true;
    },
  };
}
