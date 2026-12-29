import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { QualitySettings } from "../lib/api";
import { getLang, t, useLang, type Lang } from "../lib/i18n";
import { CODEC_LABEL } from "../lib/presets";
import { createPresetMeasurements } from "../lib/quality-preset-feedback";
import type { RemoteSession } from "../lib/session";
import "./qualityComparison.css";

type Props = {
  current: QualitySettings;
  preview: QualitySettings | null;
  original: QualitySettings | null;
  evidence: RemoteSession["qualityEvidence"];
  kbps: number;
};

const feedbackCopy = {
  en: {
    rtt: "Reported round-trip latency",
    unavailable: "Recent latency evidence unavailable.",
    unknown: "Congestion or recovery is unclear.",
    congested: "Sustained latency rise may indicate congestion.",
    recovered: "Latency returned near its earlier level.",
  },
  ko: {
    rtt: "보고된 왕복 지연 시간",
    unavailable: "최근 지연 시간 측정값이 없습니다.",
    unknown: "혼잡 또는 회복 여부를 판단하기 어렵습니다.",
    congested: "지연 시간이 계속 높습니다. 혼잡 가능성이 있습니다.",
    recovered: "지연 시간이 이전 수준에 가까워졌습니다.",
  },
};

function useActiveDesktop() {
  const [session, setSession] = useState<RemoteSession>();
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    // The standalone comparison also renders without a browser session.
    void import("../lib/store").then(({ isDesktop, store }) => {
      if (cancelled) return;
      const update = () => {
        const { view, sessions } = store.get();
        const active = sessions.find((item) => item.id === view);
        setSession(active && isDesktop(active) ? active : undefined);
      };
      unsubscribe = store.subscribe(update);
      update();
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);
  return session;
}

function usePresetFeedback(session: RemoteSession | undefined) {
  type Measurements = ReturnType<typeof createPresetMeasurements>;
  const [sample, setSample] = useState<ReturnType<Measurements["read"]>>();

  useLayoutEffect(() => {
    setSample(undefined);
    if (!session) return;

    let previous = session.stats;
    let readings = createPresetMeasurements(previous);
    let connection = session.qualityConnection;
    let settings = session.settings;
    let mode = session.qualityEvidence.videoMode;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const publish = () => {
      clearTimeout(expiry);
      const now = performance.now();
      const next = readings.read(now);
      setSample(next);
      if (Number.isFinite(next.nextExpiry)) {
        expiry = setTimeout(publish, Math.ceil(next.nextExpiry - now));
      }
    };

    const unsubscribe = session.subscribe(() => {
      const stats = session.stats;
      const nextConnection = session.qualityConnection;
      const evidence = session.qualityEvidence;
      const sameConnection = connection === nextConnection;
      const sameScope = sameConnection && settings === session.settings && mode === evidence.videoMode;
      const sameRoute = stats.direct === previous.direct && stats.route?.family === previous.route?.family;
      const active = nextConnection !== null && evidence.videoMode === "active";
      if (sameScope && sameRoute && active && stats === previous) return;
      if (!sameConnection) readings = createPresetMeasurements(stats);
      else if (!sameRoute) readings.reset();
      previous = stats;
      connection = nextConnection;
      settings = session.settings;
      mode = evidence.videoMode;
      readings.observe(performance.now(),
        sameRoute ? stats : { ...stats, fpsIntervalMs: null }, sameScope && active);
      publish();
    });
    return () => {
      unsubscribe();
      clearTimeout(expiry);
    };
  }, [session]);

  return sample;
}

const subscribeToRenderer = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

export function QualityComparison(props: Props) {
  const isClient = useSyncExternalStore(subscribeToRenderer, getClientSnapshot, getServerSnapshot);
  if (isClient) return <LiveQualityComparison {...props} />;

  const { receivedFps } = props.evidence;
  const rate = receivedFps !== null && Number.isFinite(receivedFps) && receivedFps >= 0 &&
    Number.isFinite(props.kbps) && props.kbps >= 0 ? props.kbps : null;
  return <QualityComparisonView {...props} lang={getLang()} rate={rate} />;
}

function LiveQualityComparison(props: Props) {
  const lang = useLang();
  const active = useActiveDesktop();
  const session = active?.settings === props.current ? active : undefined;
  const sample = usePresetFeedback(session);
  return <QualityComparisonView {...props} lang={lang} rate={sample?.kbps} sample={sample} />;
}

function QualityComparisonView({ current, preview, original, evidence, lang, rate, sample }: Props & {
  lang: Lang;
  rate: number | null | undefined;
  sample?: ReturnType<typeof usePresetFeedback>;
}) {
  const feedback = sample?.feedback ?? "unavailable";
  const copy = feedbackCopy[lang];
  const rttMs = sample?.rttMs;
  const { videoMode, encoderCodec } = evidence;

  const settings = [
    { label: "quality.compare.current", values: current },
    { label: "quality.compare.preview", values: preview },
    { label: "quality.compare.original", values: original },
  ] as const;

  return (
    <div className="quality-comparison" data-testid="quality-comparison">
      <div className="quality-comparison-settings">
        {settings.map(({ label, values }) => values && (
          <div className="quality-comparison-setting" key={label}>
            <strong>{t(label)}</strong>
            <dl className="quality-comparison-values">
              <dt>{t("quality.resolution")}</dt>
              <dd>{values.maxShort === 0 ? t("quality.native") : `${values.maxShort}p`}</dd>
              <dt>{t("quality.fps")}</dt>
              <dd>{values.fps} FPS</dd>
              <dt>{t("quality.bitrate")}</dt>
              <dd>{values.bitrateKbps} kbps</dd>
              <dt>{t("quality.adaptive")}</dt>
              <dd>{t(values.adaptive ? "quality.compare.adaptiveOn" : "quality.compare.adaptiveOff")}</dd>
              <dt>{t("quality.codec")}</dt>
              <dd>{CODEC_LABEL[values.codec]}</dd>
            </dl>
          </div>
        ))}
      </div>
      <dl className="quality-comparison-values">
        <dt>{t("quality.compare.received")}</dt>
        <dd>{rate != null && videoMode !== "paused" ? `${rate} kbps` : t("quality.compare.unknown")}</dd>
        <dt>{t("quality.compare.encoder")}</dt>
        <dd>{encoderCodec === null ? t("quality.compare.unknown") : CODEC_LABEL[encoderCodec]}</dd>
        <dt>{copy.rtt}</dt>
        <dd>{rttMs != null ? `${Math.round(rttMs)} ms` : t("quality.compare.unknown")}</dd>
      </dl>
      <p className="quality-comparison-note">{t("quality.compare.limitNote")}</p>
      <p className="quality-comparison-feedback" role="status" data-testid="quality-preset-feedback"
        data-state={feedback}>
        {copy[feedback]}
      </p>
    </div>
  );
}
