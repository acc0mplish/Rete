import type { QualitySettings } from "../lib/api";
import { t } from "../lib/i18n";
import { CODEC_LABEL } from "../lib/presets";
import type { RemoteSession } from "../lib/session";
import "./qualityComparison.css";

type Props = {
  current: QualitySettings;
  preview: QualitySettings | null;
  original: QualitySettings | null;
  evidence: RemoteSession["qualityEvidence"];
  kbps: number;
};

export function QualityComparison({ current, preview, original, evidence, kbps }: Props) {
  const { receivedFps, videoMode, encoderCodec } = evidence;
  const hasReceivedRate = videoMode !== "paused" &&
    receivedFps !== null && Number.isFinite(receivedFps) && receivedFps >= 0 &&
    Number.isFinite(kbps) && kbps >= 0;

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
        <dd>{hasReceivedRate ? `${kbps} kbps` : t("quality.compare.unknown")}</dd>
        <dt>{t("quality.compare.encoder")}</dt>
        <dd>{encoderCodec === null ? t("quality.compare.unknown") : CODEC_LABEL[encoderCodec]}</dd>
      </dl>
      <p className="quality-comparison-note">{t("quality.compare.limitNote")}</p>
    </div>
  );
}
