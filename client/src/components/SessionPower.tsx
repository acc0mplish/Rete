import { useEffect, useId, useState, useSyncExternalStore } from "react";
import { useLang } from "../lib/i18n";
import { createSessionPower, type SessionPowerController } from "../lib/session-power";
import { hostPowerReading } from "../lib/session-power-policy";
import { remotePowerControlState } from "../lib/session-power-scope";
import styles from "./localPower.css?inline";

const unavailable = createSessionPower();

const strings = {
  en: {
    title: "Remote host power",
    allowed: "Hold sleep for this session only.",
    setting: "The host’s persistent Prevent automatic sleeping setting is separate.",
    excluded: "Session sleep hold is excluded.",
    denied: "Your organization disallows session sleep hold.",
    unsupported: "Host sleep hold is unavailable.",
    revoked: "Host sleep hold access was revoked.",
    disconnected: "Host session disconnected.",
    idle: "",
    requesting: "Requesting sleep hold…",
    held: "Sleep hold active for this session.",
    releasing: "Waiting for sleep hold cleanup…",
    acquireFailed: "Could not hold host sleep.",
    releaseFailed: "Could not release your sleep hold.",
    battery: "On battery",
    charging: "Charging",
    pluggedIn: "Plugged in",
    request: "Hold sleep for this session",
    cancel: "Release my sleep hold",
    cancelRequest: "Cancel request",
    retryRelease: "Retry release",
  },
  ko: {
    title: "원격 호스트 전원",
    allowed: "이 세션 동안만 호스트 절전을 보류합니다.",
    setting: "호스트의 영구 설정인 자동 잠자기 방지는 별도로 관리됩니다.",
    excluded: "세션 절전 보류 기능이 제외되었습니다.",
    denied: "조직에서 세션 절전 보류를 허용하지 않습니다.",
    unsupported: "호스트 절전 보류를 사용할 수 없습니다.",
    revoked: "호스트 절전 보류 접근 권한이 철회되었습니다.",
    disconnected: "호스트 세션 연결이 종료되었습니다.",
    idle: "",
    requesting: "절전 보류 요청 중…",
    held: "이 세션의 절전 보류가 적용되었습니다.",
    releasing: "절전 보류 해제 대기 중…",
    acquireFailed: "호스트 절전 보류에 실패했습니다.",
    releaseFailed: "내 절전 보류를 해제하지 못했습니다.",
    battery: "배터리 사용 중",
    charging: "충전 중",
    pluggedIn: "전원 연결됨",
    request: "이 세션 동안 절전 보류",
    cancel: "내 절전 보류 해제",
    cancelRequest: "요청 취소",
    retryRelease: "해제 재시도",
  },
};

export default function SessionPower({ controller }: { controller?: SessionPowerController }) {
  const copy = strings[useLang()];
  const id = useId();
  const source = controller ?? unavailable;
  const { availability, phase, hostPower } = useSyncExternalStore(
    source.subscribe, source.getSnapshot, source.getSnapshot,
  );
  const controls = remotePowerControlState({ availability, phase, hostPower });
  const [clock, setClock] = useState(() => Date.now());
  const currentPower = controls.hostPowerVisible && hostPower
    ? hostPowerReading(hostPower, Date.now())
    : undefined;
  useEffect(() => {
    const expiresAt = currentPower?.expiresAt;
    if (expiresAt === undefined) return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setClock(Date.now()), Math.min(remaining + 1, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [currentPower?.expiresAt, clock]);

  return (
    <section className="session-power-panel" aria-labelledby={id}
      data-power-scope="remote" data-availability={availability} data-phase={phase}>
      <style>{styles}</style>
      <strong id={id}>{copy.title}</strong>
      <div>{copy.setting}</div>
      {currentPower && <div>{copy[currentPower.state]} · {currentPower.percent}%</div>}
      <div role="status">
        <div>{copy[availability]}</div>
        {phase !== "idle" && <div>{copy[phase]}</div>}
      </div>
      {controls.requestVisible && (
        <button type="button" disabled={!controls.requestEnabled} onClick={() => void source.request()}>{copy.request}</button>
      )}
      {controls.cancelVisible && (
        <button type="button" onClick={() => void source.cancel()}>
          {phase === "requesting" ? copy.cancelRequest : copy.cancel}
        </button>
      )}
      {controls.retryReleaseVisible && (
        <button type="button" onClick={() => void source.retryRelease()}>{copy.retryRelease}</button>
      )}
    </section>
  );
}
