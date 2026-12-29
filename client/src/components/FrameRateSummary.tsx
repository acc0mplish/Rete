import { useId, useLayoutEffect, useState } from "react";
import {
  canCaptureFrameRateSample, captureFrameRateSample, observeFrameRates,
  type FrameRateComparison, type FrameRateObservation, type FrameRateSample,
} from "../lib/frame-rate-summary";
import { useLang, useT } from "../lib/i18n";
import { CODEC_LABEL } from "../lib/presets";
import "./frameRateSummary.css";

export type FrameRateSource = {
  read(): FrameRateObservation;
  subscribe(listener: () => void): () => void;
};

const copy = {
  en: {
    title: "Frame rate summary",
    current: "Current reports",
    capture: "Capture sample",
    clear: "Clear samples",
    comparison: "Captured samples",
    codec: "Reported encoder codec",
    resolution: "Reported encoder resolution",
    route: "Media route",
    interval: "Received FPS interval",
    awaiting: "Waiting for frame rate reports.",
    hidden: "Presentation unavailable in background.",
    zero: "A static scene can report 0 FPS. Scene activity is unknown.",
    sample: "Sample",
  },
  ko: {
    title: "프레임 속도 요약",
    current: "현재 보고값",
    capture: "표본 캡처",
    clear: "표본 지우기",
    comparison: "캡처한 표본",
    codec: "보고된 인코더 코덱",
    resolution: "보고된 인코더 해상도",
    route: "미디어 경로",
    interval: "수신 FPS 측정 구간",
    awaiting: "프레임 속도 보고를 기다리는 중입니다.",
    hidden: "백그라운드에서는 표시 FPS를 확인할 수 없습니다.",
    zero: "정지 화면에서도 0 FPS가 보고될 수 있습니다. 화면 움직임은 미확인입니다.",
    sample: "표본",
  },
};

function Sample({ sample, label }: { sample: FrameRateSample; label: string }) {
  const labels = copy[useLang()];
  const t = useT();
  const { rates, codec, resolution, route } = sample;
  const unknown = t("quality.diagnostics.unknown");
  const fps = (value: number | null) => {
    if (value === null) return unknown;
    return value > 0 && value < 0.1 ? "<0.1 FPS" : `${value} FPS`;
  };
  const rows = [
    [t("quality.diagnostics.targetFps"), fps(rates.target)],
    [t("quality.diagnostics.requestedFps"), fps(rates.requested)],
    [t("quality.diagnostics.receivedFps"), fps(rates.received)],
    [t("quality.diagnostics.presentedFps"), fps(rates.presented)],
    [labels.codec, codec === null ? unknown : CODEC_LABEL[codec]],
    [labels.resolution, resolution ? `${resolution.width} × ${resolution.height}` : unknown],
    [labels.route, route === null ? unknown : t(route === "direct" ? "session.direct" : "session.relayed")],
    [labels.interval, sample.intervalMs === null ? unknown : `${Number(sample.intervalMs.toFixed(3))} ms`],
  ];
  return (
    <div className="frame-rate-sample">
      <strong>{label}</strong>
      <dl>
        {rows.map(([name, value]) => (
          <div key={name}><dt>{name}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {rates.mode === "paused" && <p>{t("quality.diagnostics.paused")}</p>}
      {rates.mode === "background" && <p>{labels.hidden}</p>}
      {rates.mode === "active" && !canCaptureFrameRateSample(sample) && <p>{labels.awaiting}</p>}
      {(rates.received === 0 || rates.presented === 0) && <p>{labels.zero}</p>}
    </div>
  );
}

export function FrameRateSummary({ source }: { source: FrameRateSource }) {
  const labels = copy[useLang()];
  const heading = useId();
  const [view, setView] = useState<{ source: FrameRateSource; comparison: FrameRateComparison } | null>(null);
  useLayoutEffect(() => {
    const update = () => {
      const observation = source.read();
      setView((previous) => ({
        source,
        comparison: observeFrameRates(previous?.source === source ? previous.comparison : null, observation),
      }));
    };
    const unsubscribe = source.subscribe(update);
    update();
    return unsubscribe;
  }, [source]);

  const comparison = view?.source === source ? view.comparison : null;
  return (
    <details className="frame-rate-summary" data-testid="frame-rate-summary">
      <summary>{labels.title}</summary>
      {comparison && <>
        <Sample sample={comparison.current} label={labels.current} />
        <div className="frame-rate-actions">
          <button type="button" data-testid="frame-rate-capture" disabled={!canCaptureFrameRateSample(comparison.current)}
            onClick={() => setView((previous) => previous?.source === source
              ? { source, comparison: captureFrameRateSample(previous.comparison) } : previous)}>
            {labels.capture}
          </button>
          {comparison.saved.length > 0 && (
            <button type="button" onClick={() => setView((previous) => previous?.source === source
              ? { source, comparison: { ...previous.comparison, saved: [] } } : previous)}>
              {labels.clear}
            </button>
          )}
        </div>
        {comparison.saved.length > 0 && (
          <section aria-labelledby={heading} data-testid="frame-rate-comparison">
            <h3 id={heading}>{labels.comparison}</h3>
            <div className="frame-rate-comparison">
              {comparison.saved.map((sample, index) => (
                <Sample key={index} sample={sample} label={`${labels.sample} ${index + 1}`} />
              ))}
            </div>
          </section>
        )}
      </>}
    </details>
  );
}
