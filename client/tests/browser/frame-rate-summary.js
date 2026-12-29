import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { FrameRateSummary } from "../../src/components/FrameRateSummary.tsx";
import { setLang } from "../../src/lib/i18n.ts";

// Same moving scene sampled by independent receive and native-present counters.
const scene = Array.from({ length: 240 }, (_, frame) => ({
  at: frame * (1000 / 120),
  position: frame % 80,
}));
const encoder = { codec: "h264", width: 1920, height: 1080, name: "private-device" };

function measure(cap, intervalMs) {
  const delivered = scene.filter((_, frame) => frame % (120 / cap) === 0)
    .filter((_, frame) => frame % 20 !== 0);
  const presented = delivered.filter((_, frame) => frame % 12 !== 0);
  const count = (frames, start, end) =>
    frames.filter(({ at }) => at >= start && at < end).length * 1000 / (end - start);
  return { receivedFps: count(delivered, 0, intervalMs), presentedFps: count(presented, 100, 1600) };
}

let observation;
let sequence = 0;
const listeners = new Set();
const source = {
  read: () => observation,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
const root = createRoot(document.body);

export function report(language, cap, patch = {}) {
  setLang(language);
  const { evidence, stats, ...scope } = patch;
  const fpsIntervalMs = cap === 30 ? 1000 : 1200;
  const fpsSequence = stats?.fpsSequence ?? ++sequence;
  observation = {
    connection: 71342,
    surface: "private-surface",
    target: cap,
    stats: { direct: false, address: "192.0.2.44", fpsSequence, fpsIntervalMs,
      rttSequence: observation?.stats.rttSequence ?? 1, ...stats },
    encoder,
    ...scope,
    evidence: { requestedFps: cap, videoMode: "active", ...measure(cap, fpsIntervalMs), ...evidence },
  };
  root.render(createElement(FrameRateSummary, { source }));
  for (const listener of listeners) listener();
}
