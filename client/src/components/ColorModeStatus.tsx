import { colorModeStatus, type ColorModeEvidence } from "../lib/color-mode";
import { useLang } from "../lib/i18n";
import { CODEC_LABEL } from "../lib/presets";
import "./colorModeStatus.css";

const copy = {
  en: {
    title: "AV1 4:4:4 · 8-bit SDR",
    setting: "Selected in settings",
    selectedCodec: "Selected codec",
    on: "On",
    off: "Off",
    encoder: "Latest encoder reported by host",
    request: "Requested codec",
    decoderSupport: "Local AV1 High decoder",
    hostSupport: "Host AV1 High support",
    yes: "Supported",
    no: "Unsupported",
    unknown: "Unreported",
    connection: "Waiting for the current connection.",
    decoder: "This device cannot decode AV1 High.",
    hostPending: "Waiting for the host capability report.",
    hostMissing: "The host did not list AV1 High.",
    requestPending: "Waiting for the codec request.",
    otherRequest: "The connection requested another codec.",
    reportPending: "Waiting for the host encoder report.",
    otherEncoder: "The host reported another encoder.",
  },
  ko: {
    title: "AV1 4:4:4 · 8비트 SDR",
    setting: "설정에서 선택",
    selectedCodec: "선택한 코덱",
    on: "켜짐",
    off: "꺼짐",
    encoder: "호스트가 최근 보고한 인코더",
    request: "요청한 코덱",
    decoderSupport: "이 기기의 AV1 High 디코더",
    hostSupport: "호스트의 AV1 High 지원",
    yes: "지원",
    no: "미지원",
    unknown: "보고 없음",
    connection: "현재 연결을 기다리는 중입니다.",
    decoder: "이 기기에서 AV1 High를 디코딩할 수 없습니다.",
    hostPending: "호스트의 지원 정보 보고를 기다리는 중입니다.",
    hostMissing: "호스트의 지원 목록에 AV1 High가 없습니다.",
    requestPending: "코덱 요청을 기다리는 중입니다.",
    otherRequest: "연결에서 다른 코덱을 요청했습니다.",
    reportPending: "호스트의 인코더 보고를 기다리는 중입니다.",
    otherEncoder: "호스트가 다른 인코더를 보고했습니다.",
  },
};

export default function ColorModeStatus({ evidence, detailed = false }: {
  evidence: ColorModeEvidence;
  detailed?: boolean;
}) {
  const messages = copy[useLang()];
  const { selected, requested, reported, host, reason } = colorModeStatus(evidence);
  return (
    <div className="color-mode-status" data-testid={detailed ? "color-mode-diagnostics" : "color-mode-status"}>
      <strong>{messages.title}</strong>
      <dl>
        <dt>{messages.setting}</dt>
        <dd>{selected ? messages.on : messages.off}</dd>
        {detailed && <>
          <dt>{messages.selectedCodec}</dt>
          <dd>{CODEC_LABEL[evidence.selectedCodec]}</dd>
          <dt>{messages.decoderSupport}</dt>
          <dd>{evidence.hasDecoder ? messages.yes : messages.no}</dd>
          <dt>{messages.hostSupport}</dt>
          <dd>{host === null ? messages.unknown : host ? messages.yes : messages.no}</dd>
        </>}
        <dt>{messages.request}</dt>
        <dd>{requested === null ? messages.unknown : CODEC_LABEL[requested]}</dd>
        <dt>{messages.encoder}</dt>
        <dd>{reported === null ? messages.unknown : CODEC_LABEL[reported]}</dd>
      </dl>
      {reason && <p>{messages[reason]}</p>}
    </div>
  );
}
