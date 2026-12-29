import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QualityDiagnostics } from "../../src/components/QualityDiagnostics.tsx";
import { setLang } from "../../src/lib/i18n.ts";

const root = createRoot(document.body);
const profiles = {
  A: {
    selectedCodec: "av1",
    decoders: ["av1", "h265", "h264"],
    hostCodecs: ["h265", "h264"],
    requestedCodec: "h265",
    encoderCodec: "h264",
  },
  B: {
    decoders: ["av1", "h264"],
    hostCodecs: undefined,
    requestedCodec: "av1",
    encoderCodec: null,
  },
};

export function render(language, slot) {
  setLang(language);
  const { decoders, ...evidence } = profiles[slot];
  flushSync(() => root.render(h(QualityDiagnostics, {
    key: slot,
    settings: { codec: evidence.requestedCodec, fps: 60 },
    decoders,
    evidence: {
      ...evidence,
      receivedFps: null,
      presentedFps: null,
      requestedFps: null,
      videoMode: "active",
    },
  })));
}
