import { createElement as h, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { QualityDiagnostics } from "../../src/components/QualityDiagnostics.tsx";
import { setLang } from "../../src/lib/i18n.ts";

const Status = lazy(() => import("../../src/components/ColorModeStatus.tsx"));
const root = createRoot(document.body);

export function render(language, patch = {}) {
  setLang(language);
  const evidence = {
    selectedCodec: "av1High",
    connection: 1,
    hasDecoder: true,
    hostCodecs: ["av1High"],
    requestedCodec: "av1High",
    encoderCodec: null,
    requestedFps: null,
    receivedFps: null,
    presentedFps: null,
    videoMode: "active",
    ...patch,
  };
  const status = (detailed) => h(Suspense, { fallback: null }, h(Status, { evidence, detailed }));
  root.render(h("main", null, status(false), h(QualityDiagnostics, {
    settings: { codec: evidence.selectedCodec, fps: 30 },
    evidence,
    decoders: evidence.hasDecoder ? ["av1High"] : [],
    colorStatus: status(true),
  })));
}
