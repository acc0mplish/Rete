export type FrameRateEvidence = {
  requestedFps: number | null;
  receivedFps: number | null;
  presentedFps: number | null;
  videoMode: "active" | "background" | "paused";
};

function roundedFps(value: number | null, allowZero = false): number | null {
  if (value === null || !Number.isFinite(value) || value < 0 || (!allowZero && value === 0)) {
    return null;
  }
  if (Number.isInteger(value)) return value === 0 ? 0 : value;
  // Preserve a positive observation below display precision.
  if (value < 0.05) return value;
  return Math.round(value * 10) / 10;
}

export function frameRates(target: number, evidence: FrameRateEvidence) {
  const mode = evidence.videoMode;
  return {
    target: roundedFps(target),
    requested: mode === "paused" ? null : roundedFps(evidence.requestedFps),
    received: mode === "paused" ? null : roundedFps(evidence.receivedFps, true),
    presented: mode === "active" ? roundedFps(evidence.presentedFps, true) : null,
    mode,
  };
}

export { FramePacing } from "./frame-pacing.ts";
