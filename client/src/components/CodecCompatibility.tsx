import { useId, useState, useSyncExternalStore } from "react";
import { codecProfile, type CodecEvidence, type CodecProfile } from "../lib/codec-compatibility";
import type { Codec } from "../lib/api";
import { getLang } from "../lib/i18n";
import { CODEC_LABEL } from "../lib/presets";
import "./codecCompatibility.css";

const copy = {
  en: {
    title: "Compare codec profiles",
    instructions: "Capture one profile, then open quality diagnostics on another device’s session and capture the other. Captures stay in this window until cleared or reloaded.",
    captureA: "Capture A",
    captureB: "Capture B",
    clear: "Clear captures",
    empty: "Not captured",
    unknown: "Unknown",
    yes: "Supported",
    no: "Not listed",
    selected: "Selected",
    requested: "Requested",
    encoder: "Reported encoder",
    controller: "Controller decoder",
    host: "Host encoder",
    requestMissing: "No codec request recorded.",
    selectedRequested: "The selected codec was requested.",
    bothMissing: "The request differs. Neither side lists the selected codec.",
    decoderMissing: "The request differs. The controller does not list the selected decoder.",
    hostMissing: "The request differs. The host does not list the selected encoder.",
    requestChanged: "The request differs. The cause is unconfirmed.",
    encoderMissing: "No host encoder report recorded.",
    encoderWithoutRequest: "The host reported an encoder. No request is recorded for comparison.",
    encoderMatches: "The reported encoder matches the request.",
    encoderChanged: "The host reported a different encoder. The cause is unconfirmed.",
  },
  ko: {
    title: "코덱 프로필 비교",
    instructions: "프로필 하나를 캡처한 뒤 다른 기기의 세션 화질 진단에서 나머지 하나를 캡처하세요. 캡처는 지우거나 새로고침할 때까지 이 창에 남습니다.",
    captureA: "A 캡처",
    captureB: "B 캡처",
    clear: "캡처 지우기",
    empty: "캡처 없음",
    unknown: "미확인",
    yes: "지원",
    no: "목록에 없음",
    selected: "선택한 코덱",
    requested: "요청한 코덱",
    encoder: "보고된 인코더",
    controller: "제어기 디코더",
    host: "호스트 인코더",
    requestMissing: "기록된 코덱 요청이 없습니다.",
    selectedRequested: "선택한 코덱을 요청했습니다.",
    bothMissing: "다른 코덱을 요청했습니다. 양쪽 목록에 선택한 코덱이 없습니다.",
    decoderMissing: "다른 코덱을 요청했습니다. 제어기 목록에 선택한 디코더가 없습니다.",
    hostMissing: "다른 코덱을 요청했습니다. 호스트 목록에 선택한 인코더가 없습니다.",
    requestChanged: "다른 코덱을 요청했습니다. 원인은 미확인입니다.",
    encoderMissing: "기록된 호스트 인코더 보고가 없습니다.",
    encoderWithoutRequest: "호스트가 인코더를 보고했습니다. 비교할 요청 기록이 없습니다.",
    encoderMatches: "보고된 인코더가 요청과 일치합니다.",
    encoderChanged: "호스트가 다른 인코더를 보고했습니다. 원인은 미확인입니다.",
  },
};

type Captures = [CodecProfile | null, CodecProfile | null];
const emptyCaptures: Captures = [null, null];
// Explicit snapshots survive switching session tabs in the same window.
let captures = emptyCaptures;

type CodecCompatibilityProps = {
  settingsCodec: Codec;
  decoders: Codec[];
  evidence: CodecEvidence;
};

const listeners = new Set<() => void>();
const getClientSnapshot = () => captures;
const getServerSnapshot = () => emptyCaptures;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setCaptures(next: Captures) {
  captures = next;
  listeners.forEach((listener) => listener());
}

export function CodecCompatibility({ settingsCodec, decoders, evidence }: CodecCompatibilityProps) {
  const messages = copy[getLang()];
  const profiles = useSyncExternalStore(subscribe, getClientSnapshot, getServerSnapshot);
  const [open, setOpen] = useState(false);
  const contentId = useId();
  const name = (codec: Codec | null) => codec === null ? messages.unknown : CODEC_LABEL[codec];
  const support = (value: boolean | null) => value === null ? messages.unknown : value ? messages.yes : messages.no;

  function capture(slot: 0 | 1) {
    const next: Captures = [...captures];
    next[slot] = codecProfile(settingsCodec, decoders, evidence);
    setCaptures(next);
  }

  function clear() {
    setCaptures(emptyCaptures);
  }

  return (
    <div className="codec-compatibility" data-testid="codec-compatibility">
      <button type="button" aria-expanded={open} aria-controls={contentId} onClick={() => setOpen(!open)}>
        {messages.title}
      </button>
      <div id={contentId} hidden={!open}>
        <p>{messages.instructions}</p>
        <div className="codec-compatibility-actions">
          <button type="button" onClick={() => capture(0)}>{messages.captureA}</button>
          <button type="button" onClick={() => capture(1)}>{messages.captureB}</button>
          <button type="button" disabled={profiles.every((profile) => profile === null)} onClick={clear}>
            {messages.clear}
          </button>
        </div>
        <div className="codec-compatibility-profiles" aria-live="polite">
          {(["A", "B"] as const).map((slot, index) => {
            const profile = profiles[index];
            return (
              <section key={slot} aria-label={slot} data-testid={`codec-profile-${slot}`}>
                <strong>{slot}</strong>
                {profile ? <>
                  <dl className="quality-diagnostics-values">
                    <dt>{messages.selected}</dt><dd>{name(profile.selected)}</dd>
                    <dt>{messages.requested}</dt><dd>{name(profile.requested)}</dd>
                    <dt>{messages.encoder}</dt><dd>{name(profile.encoder)}</dd>
                  </dl>
                  <p>{messages[profile.requestReason]}</p>
                  <p>{messages[profile.encoderReason]}</p>
                  {profile.support.map(({ codec, controller, host }) => (
                    <div key={codec} data-testid={`codec-support-${codec}`}>
                      <strong>{CODEC_LABEL[codec]}</strong>
                      <dl className="quality-diagnostics-values">
                        <dt>{messages.controller}</dt><dd>{support(controller)}</dd>
                        <dt>{messages.host}</dt><dd>{support(host)}</dd>
                      </dl>
                    </div>
                  ))}
                </> : <p>{messages.empty}</p>}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}
