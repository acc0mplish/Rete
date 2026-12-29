export type PresetFeedback = "unavailable" | "unknown" | "congested" | "recovered";

export const FEEDBACK_STALE_MS = 3500;
const MIN_INTERVAL_MS = 750;
const REQUIRED_REPORTS = 3;
const BASELINE_MAX_AGE_MS = 30_000;
const RECOVERY_DISPLAY_MS = 6000;

export function createPresetFeedback() {
  let lastReport: number | null = null;
  let lastSample: number | null = null;
  let baseline: number | null = null;
  let baselineAt = 0;
  const initial: number[] = [];
  let elevated = 0;
  let improving = 0;
  let congested = false;
  let recoveredAt: number | null = null;

  function reset() {
    lastReport = lastSample = baseline = recoveredAt = null;
    initial.length = elevated = improving = 0;
    congested = false;
  }

  function snapshot(now: number): { feedback: PresetFeedback; nextExpiry: number } {
    const rttUntil = lastReport === null ? -Infinity : lastReport + FEEDBACK_STALE_MS;
    if (now >= rttUntil) return { feedback: "unavailable", nextExpiry: Infinity };
    const baselineUntil = baselineAt + BASELINE_MAX_AGE_MS;
    if (baseline !== null && now < baselineUntil) {
      const trendUntil = Math.min(rttUntil, baselineUntil);
      if (congested) return { feedback: "congested", nextExpiry: trendUntil };
      if (recoveredAt !== null && now < recoveredAt + RECOVERY_DISPLAY_MS) {
        return { feedback: "recovered", nextExpiry: Math.min(trendUntil, recoveredAt + RECOVERY_DISPLAY_MS) };
      }
    }
    return { feedback: "unknown", nextExpiry: rttUntil };
  }

  function read(now: number): PresetFeedback {
    return snapshot(now).feedback;
  }

  function report(now: number, rttMs: number | null): PresetFeedback {
    if (rttMs === null || !Number.isFinite(rttMs) || rttMs <= 0) {
      reset();
      return "unavailable";
    }
    if (lastReport !== null) {
      const gap = now - lastReport;
      if (now >= lastReport + FEEDBACK_STALE_MS || gap < 0) reset();
    }
    if (baseline !== null && now >= baselineAt + BASELINE_MAX_AGE_MS) reset();
    lastReport = now;
    // Each Pong refreshes latency. Keep the spacing guard for trend detection.
    if (lastSample !== null && now - lastSample < MIN_INTERVAL_MS) return read(now);
    lastSample = now;

    if (baseline === null) {
      initial.push(rttMs);
      if (initial.length === REQUIRED_REPORTS) {
        baseline = initial.sort((a, b) => a - b)[1];
        baselineAt = now;
      }
    } else if (congested) {
      improving = rttMs <= baseline + Math.max(15, baseline * 0.25) ? improving + 1 : 0;
      if (improving === REQUIRED_REPORTS) {
        congested = false;
        recoveredAt = now;
        elevated = improving = 0;
      }
    } else {
      const high = rttMs >= baseline + Math.max(40, baseline * 0.5);
      if (high) recoveredAt = null;
      elevated = high ? elevated + 1 : 0;
      if (elevated === REQUIRED_REPORTS) congested = true;
    }
    return read(now);
  }

  return { reset, read, report, snapshot, get lastReport() { return lastReport; } };
}

type Stats = {
  rttMs: number | null;
  fps: number;
  kbps: number;
  rttSequence?: number;
  fpsSequence?: number;
  fpsIntervalMs?: number | null;
};

function counter(value = 0) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function createPresetMeasurements(initial: Stats) {
  const latency = createPresetFeedback();
  // The panel may open mid-connection. Cached counters have no known arrival time.
  let lastPong = counter(initial.rttSequence);
  let lastRate = counter(initial.fpsSequence);
  let rttMs: number | null = null;
  let kbps: number | null = null;
  let rateUntil = 0;

  function reset() {
    latency.reset();
    rttMs = kbps = null;
    rateUntil = 0;
  }

  function observe(now: number, stats: Stats, active: boolean) {
    const pong = counter(stats.rttSequence);
    const rate = counter(stats.fpsSequence);
    if (!active) reset();
    else {
      if (!pong || pong < lastPong) {
        latency.reset();
        rttMs = null;
      } else if (pong > lastPong) {
        latency.report(now, stats.rttMs);
        rttMs = stats.rttMs;
      }
      const duration = stats.fpsIntervalMs ?? 0;
      if (!rate || rate < lastRate) {
        rateUntil = 0;
        kbps = null;
      } else if (rate > lastRate) {
        const measured = rate - lastRate === 1 && Number.isFinite(duration) && duration >= 1 &&
          Number.isFinite(stats.fps) && stats.fps >= 0 &&
          Number.isFinite(stats.kbps) && stats.kbps >= 0;
        rateUntil = measured ? now + FEEDBACK_STALE_MS : 0;
        kbps = measured ? stats.kbps : null;
      }
    }
    // Only a new connection can restart the counters, even after expiry or pause.
    lastPong = Math.max(lastPong, pong);
    lastRate = Math.max(lastRate, rate);
  }

  function read(now: number) {
    const { feedback, nextExpiry } = latency.snapshot(now);
    return {
      feedback,
      rttMs: feedback === "unavailable" ? null : rttMs,
      kbps: now < rateUntil ? kbps : null,
      nextExpiry: Math.min(nextExpiry, rateUntil > now ? rateUntil : Infinity),
    };
  }

  return { reset, observe, read };
}
