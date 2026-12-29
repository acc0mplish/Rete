import type { Codec, SessionEvent } from "./api";
import { frameRates, type FrameRateEvidence } from "./frame-rates.ts";

type Route = "direct" | "relay";

export type FrameRateObservation = {
  connection: number | null;
  surface: string;
  target: number;
  evidence: FrameRateEvidence;
  stats: { direct: boolean | null } & Pick<Extract<SessionEvent, { type: "stats" }>,
    "fpsSequence" | "fpsIntervalMs" | "rttSequence">;
  encoder: { codec: Codec; width: number; height: number } | null;
};

export type FrameRateSample = {
  rates: ReturnType<typeof frameRates>;
  codec: Codec | null;
  resolution: { width: number; height: number } | null;
  route: Route | null;
  intervalMs: number | null;
};

export type FrameRateComparison = {
  observation: FrameRateObservation;
  lastFpsSequence: number;
  blockedStats: FrameRateObservation["stats"] | null;
  blockedEncoder: FrameRateObservation["encoder"];
  blockedPresentation: number | null;
  current: FrameRateSample;
  saved: readonly FrameRateSample[];
};

const codecs = new Set<Codec>(["h264", "h265", "av1", "av1High", "riv"]);

export function observeFrameRates(previous: FrameRateComparison | null, observation: FrameRateObservation): FrameRateComparison {
  const before = previous?.observation;
  const { connection, surface, target, evidence, stats, encoder } = observation;
  const sameScope = before !== undefined && before.connection === connection && before.surface === surface;
  const changedSurface = before !== undefined && before.surface !== surface;
  const changedConnection = before !== undefined && before.connection !== connection;
  const changedCap = sameScope && (before?.target !== target || before?.evidence.requestedFps !== evidence.requestedFps);
  const changedMode = sameScope && before?.evidence.videoMode !== evidence.videoMode;
  const sequence = stats.fpsSequence ?? 0;
  const duration = stats.fpsIntervalMs ?? 0;
  const last = changedConnection ? 0 : previous?.lastFpsSequence ?? 0;
  const blockedStats = changedConnection ? before?.stats ?? null : previous?.blockedStats ?? null;
  const validSequence = stats !== blockedStats && Number.isSafeInteger(sequence) && sequence > 0;
  const boundary = changedSurface || changedCap || changedMode || stats === blockedStats;
  // Retain the current report across unrelated UI notifications only. A new stats
  // event with the same sequence may be a route update carrying the old rate.
  const retained = stats === before?.stats && sequence === last && previous?.current.intervalMs === duration
    && before?.evidence.receivedFps === evidence.receivedFps;
  const blockedEncoder = changedSurface ? encoder
    : changedConnection ? before?.encoder ?? null
    : previous?.blockedEncoder ?? null;
  // The session exposes the presented value but no report identity or timestamp.
  const blockedPresentation = changedSurface || changedCap ? evidence.presentedFps
    : changedConnection ? before?.evidence.presentedFps ?? null
    : previous && previous.blockedPresentation === evidence.presentedFps ? previous.blockedPresentation : null;
  const connected = connection !== null;
  const paused = evidence.videoMode === "paused";
  const measured = connected && !paused && !boundary && validSequence && Number.isFinite(duration)
    && duration >= 1 && (sequence > last || retained);
  const receivedFps = measured ? evidence.receivedFps : null;
  const presentedFps = connected && evidence.presentedFps !== blockedPresentation ? evidence.presentedFps : null;
  const activeEncoder = connected && !paused && encoder !== blockedEncoder && encoder && codecs.has(encoder.codec)
    ? encoder : null;
  const direct = connected && !boundary ? stats.direct : null;
  const rates = frameRates(target, {
    videoMode: evidence.videoMode,
    requestedFps: connected ? evidence.requestedFps : null,
    receivedFps,
    presentedFps,
  });
  return {
    observation,
    lastFpsSequence: validSequence ? Math.max(last, sequence) : last,
    blockedStats,
    blockedEncoder,
    blockedPresentation,
    current: {
      rates,
      codec: activeEncoder?.codec ?? null,
      resolution: activeEncoder && validDimension(activeEncoder.width) && validDimension(activeEncoder.height)
        ? { width: activeEncoder.width, height: activeEncoder.height } : null,
      route: direct === true ? "direct" : direct === false ? "relay" : null,
      intervalMs: rates.received === null ? null : duration,
    },
    saved: connected && sameScope ? previous?.saved ?? [] : [],
  };
}

function validDimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function canCaptureFrameRateSample(sample: FrameRateSample): boolean {
  return sample.rates.received !== null || sample.rates.presented !== null;
}

export function captureFrameRateSample(state: FrameRateComparison): FrameRateComparison {
  if (!canCaptureFrameRateSample(state.current)) return state;
  return { ...state, saved: [...state.saved.slice(-1), state.current] };
}
