import type { ReactNode } from "react";
import type { Codec, QualitySettings } from "../lib/api";
import { codecDiagnostics } from "../lib/codec-diagnostics";
import { frameRates } from "../lib/frame-rates";
import { t } from "../lib/i18n";
import { CODEC_LABEL } from "../lib/presets";
import type { RemoteSession } from "../lib/session";
import { CodecCompatibility } from "./CodecCompatibility";
import "./qualityDiagnostics.css";

type Props = {
  settings: Pick<QualitySettings, "fps" | "codec">;
  evidence: RemoteSession["qualityEvidence"];
  decoders: Codec[];
  colorStatus?: ReactNode;
};

export function QualityDiagnostics({ settings, evidence, decoders, colorStatus }: Props) {
  const rates = frameRates(settings.fps, evidence);
  const selected = evidence.selectedCodec ?? settings.codec;
  const codecName = (codec: Codec | null) => codec === null ? t("quality.diagnostics.unreported") : CODEC_LABEL[codec];
  const fps = (value: number | null) => value === null ? t("quality.diagnostics.unknown") : `${value} FPS`;

  return (
    <details className="quality-diagnostics" data-testid="quality-diagnostics">
      <summary>{t("quality.diagnostics.title")}</summary>
      {colorStatus ?? <dl className="quality-diagnostics-values">
        <dt>{t("quality.diagnostics.selected")}</dt>
        <dd>{codecName(selected)}</dd>
        <dt>{t("quality.diagnostics.requestedCodec")}</dt>
        <dd>{codecName(evidence.requestedCodec)}</dd>
        <dt>{t("quality.diagnostics.encoderCodec")}</dt>
        <dd>{codecName(evidence.encoderCodec)}</dd>
      </dl>}
      <ul className="quality-diagnostics-codecs" role="list">
        {codecDiagnostics(decoders, evidence.hostCodecs).map(({ codec, local, remote, selectable }) => (
          <li key={codec} data-testid="quality-codec-row">
            <strong>{CODEC_LABEL[codec]}</strong>
            <dl className="quality-diagnostics-values">
              <dt>{t("quality.diagnostics.localDecoder")}</dt>
              <dd>{t(local ? "quality.diagnostics.supported" : "quality.diagnostics.unsupported")}</dd>
              <dt>{t("quality.diagnostics.hostEncoder")}</dt>
              <dd>{t(remote === null ? "quality.diagnostics.unreported" : remote ? "quality.diagnostics.listed" : "quality.noEncoder")}</dd>
              <dt>{t("quality.diagnostics.selection")}</dt>
              <dd>{t(selectable ? "quality.diagnostics.available" : "quality.diagnostics.unavailable")}</dd>
            </dl>
          </li>
        ))}
      </ul>
      <CodecCompatibility settingsCodec={settings.codec} decoders={decoders} evidence={evidence} />
      {rates.mode !== "active" && <p>{t(`quality.diagnostics.${rates.mode}`)}</p>}
      <dl className="quality-diagnostics-values">
        <dt>{t("quality.diagnostics.targetFps")}</dt>
        <dd data-testid="quality-fps-target">{fps(rates.target)}</dd>
        <dt>{t("quality.diagnostics.requestedFps")}</dt>
        <dd data-testid="quality-fps-requested">{fps(rates.requested)}</dd>
        <dt>{t("quality.diagnostics.receivedFps")}</dt>
        <dd data-testid="quality-fps-received">{fps(rates.received)}</dd>
        <dt>{t("quality.diagnostics.presentedFps")}</dt>
        <dd data-testid="quality-fps-presented">{fps(rates.presented)}</dd>
      </dl>
    </details>
  );
}
