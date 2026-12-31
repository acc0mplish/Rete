import { useId } from "react";
import type { QualitySettings } from "../../lib/api.ts";
import { CODEC_LABELS, type CodecObservationReader } from "../../../management/codecObservation.ts";
import {
  advisorQualityAuthority, advisorQualityTarget, advisorSessionView,
} from "../../../management/supportAdvisor.ts";
import type { SupportPreviewRow } from "../../../management/supportApi.ts";
import type {
  SessionQualityAuthority, SessionQualityPrincipal, SessionQualityReader,
} from "../../../management/sessionQuality.ts";
import { CodecObservation } from "./CodecObservation.tsx";
import { SessionQuality } from "./SessionQuality.tsx";
import "./supportTermination.css";

const copy = {
  ko: {
    title: "세션 상세",
    target: "설정 목표",
    measured: "측정 결과",
    noTarget: "설정 목표가 제공되지 않았습니다.",
    qualityUnavailable: "현재 세션에 적용되는 품질 권한이 없습니다.",
    fps: "초당 프레임",
    bitrate: "비트레이트",
    maxShort: "출력 짧은 변 상한",
    adaptive: "적응형",
    codec: "코덱",
    original: "원본",
    on: "켜짐",
    off: "꺼짐",
    kbps: "kbps",
  },
  en: {
    title: "Session detail",
    target: "Configured target",
    measured: "Measured result",
    noTarget: "No configured target is available.",
    qualityUnavailable: "No current quality authority applies to this session.",
    fps: "Frame rate",
    bitrate: "Bitrate",
    maxShort: "Output short-side limit",
    adaptive: "Adaptive",
    codec: "Codec",
    original: "Original",
    on: "On",
    off: "Off",
    kbps: "kbps",
  },
} as const;

export interface SupportSessionQualityInput {
  principal: SessionQualityPrincipal;
  authority: SessionQualityAuthority | null;
  readSessionQuality: SessionQualityReader;
}

export interface SupportSessionDetailProps {
  language: keyof typeof copy;
  session: SupportPreviewRow;
  target?: QualitySettings | null;
  quality?: SupportSessionQualityInput | null;
  codec?: { scopeRevision: number; reader: CodecObservationReader } | null;
}

// Read-only advisor detail. Reuses SessionQuality and CodecObservation without
// synthesizing measurements or targets when the caller has none.
export function SupportSessionDetail({ language, session, target, quality, codec }: SupportSessionDetailProps) {
  const heading = useId();
  const labels = copy[language];
  const view = advisorSessionView(session, language);
  const targetView = advisorQualityTarget(target);
  const authority = quality
    ? advisorQualityAuthority(quality.authority, session, quality.principal.operatorId, Date.now())
    : null;

  return (
    <section className="mgmt-support-queue" aria-labelledby={heading} data-testid="support-session-detail"
      lang={language}>
      <h3 id={heading}>{labels.title}</h3>
      <p>{session.id} · {view.transport} · <strong>{view.status}</strong></p>
      {target !== undefined && (
        <section aria-label={labels.target}>
          <h4>{labels.target}</h4>
          {targetView ? (
            <dl>
              <div><dt>{labels.fps}</dt><dd>{targetView.fps}</dd></div>
              <div><dt>{labels.bitrate}</dt><dd>{targetView.bitrateKbps} {labels.kbps}</dd></div>
              <div><dt>{labels.maxShort}</dt>
                <dd>{targetView.maxShort === 0 ? labels.original : targetView.maxShort}</dd></div>
              <div><dt>{labels.adaptive}</dt><dd>{targetView.adaptive ? labels.on : labels.off}</dd></div>
              <div><dt>{labels.codec}</dt><dd>{CODEC_LABELS[targetView.codec]}</dd></div>
            </dl>
          ) : <p>{labels.noTarget}</p>}
        </section>
      )}
      {quality && (
        <section aria-label={labels.measured}>
          <h4>{labels.measured}</h4>
          {authority ? (
            <SessionQuality
              key={JSON.stringify([session.id, authority.assignmentId, authority.principal.operatorId,
                authority.expiresAt])}
              language={language}
              activeSessionId={session.id}
              principal={authority.principal}
              authority={authority}
              readSessionQuality={quality.readSessionQuality}
            />
          ) : <p role="status">{labels.qualityUnavailable}</p>}
        </section>
      )}
      {codec && (
        <CodecObservation
          locale={language}
          scopeKey={session.id}
          scopeRevision={codec.scopeRevision}
          reader={codec.reader}
        />
      )}
    </section>
  );
}
