import { useId, useSyncExternalStore } from "react";
import { useLang } from "../lib/i18n";
import { protections } from "../lib/local-protection";
import type { ProtectionSession } from "../lib/protection-session";
import "./protectionState.css";

const strings = {
  en: {
    title: "Simulated session protection",
    idle: "Protection has not been requested.",
    pending: "Protection requested. Waiting for confirmation.",
    confirmed: "Required protections confirmed.",
    unsupported: "A required protection is unsupported.",
    denied: "A required protection was denied.",
    revoked: "Protection was revoked.",
    onsite: "Protection was released onsite.",
    disconnected: "Session disconnected.",
    screen: "Screen protection response",
    input: "Input protection response",
    unconfirmed: "Unconfirmed",
    received: "Confirmed",
    unavailable: "Unsupported",
    rejected: "Denied",
    cleanupPending: "Waiting for release confirmation.",
    cleanupConfirmed: "Release confirmed.",
    late: "Late response received during cleanup.",
    lockApproval: "Approve simulated lock and end session",
    awaitingRelease: "Exit lock decision awaits release confirmation.",
    allowed: "Simulated exit lock allowed.",
    blocked: "Simulated exit lock blocked.",
    request: "Approve and request protection",
    action: "Run simulated sensitive action",
    release: "Release onsite",
    end: "End session",
  },
  ko: {
    title: "모의 세션 보호",
    idle: "보호를 아직 요청하지 않았습니다.",
    pending: "보호를 요청했습니다. 확인을 기다리는 중입니다.",
    confirmed: "필수 보호를 모두 확인했습니다.",
    unsupported: "필수 보호 중 지원되지 않는 항목이 있습니다.",
    denied: "필수 보호 중 거부된 항목이 있습니다.",
    revoked: "보호가 회수되었습니다.",
    onsite: "현장에서 보호를 해제했습니다.",
    disconnected: "세션 연결이 종료되었습니다.",
    screen: "화면 보호 응답",
    input: "입력 보호 응답",
    unconfirmed: "미확인",
    received: "확인됨",
    unavailable: "미지원",
    rejected: "거부됨",
    cleanupPending: "해제 확인을 기다리는 중입니다.",
    cleanupConfirmed: "해제를 확인했습니다.",
    late: "해제 중 늦은 응답을 받았습니다.",
    lockApproval: "모의 잠금 승인 후 세션 종료",
    awaitingRelease: "해제가 확인되면 종료 잠금 여부를 판정합니다.",
    allowed: "모의 종료 잠금이 허용되었습니다.",
    blocked: "모의 종료 잠금이 차단되었습니다.",
    request: "보호 승인 및 요청",
    action: "모의 민감 작업 실행",
    release: "현장 해제",
    end: "세션 종료",
  },
};

const responseLabels = { confirmed: "received", unsupported: "unavailable", denied: "rejected" } as const;

export default function ProtectionState({ session }: { session: ProtectionSession }) {
  const copy = strings[useLang()];
  const title = useId();
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);

  return (
    <section className="protection-state" aria-labelledby={title}>
      <h2 id={title}>{copy.title}</h2>
      <div role="status">
        <p>{copy[state.phase]}</p>
        {state.cleanup === "pending" && <p>{copy.cleanupPending}</p>}
        {state.cleanup === "confirmed" && <p>{copy.cleanupConfirmed}</p>}
        {state.cleanup === "pending" && state.lateSignal && <p>{copy.late}</p>}
        {state.exitLock !== "undecided" && <p>{copy[state.exitLock]}</p>}
      </div>
      <dl>
        {protections.map((kind) => {
          const signal = state.signals[kind];
          return <div key={kind}><dt>{copy[kind]}</dt><dd>{copy[signal ? responseLabels[signal] : "unconfirmed"]}</dd></div>;
        })}
      </dl>
      <div className="protection-state-actions">
        <button type="button" disabled={!state.canRequest} onClick={(event) => { if (event.nativeEvent.isTrusted) session.request(true); }}>{copy.request}</button>
        <button type="button" disabled={!state.canAct} onClick={() => session.runSensitiveAction()}>{copy.action}</button>
        <button type="button" disabled={!state.canReleaseOnsite} onClick={() => session.releaseOnsite()}>{copy.release}</button>
        {state.canEnd && <>
          <button type="button" onClick={() => session.end()}>{copy.end}</button>
          {state.canApproveLock && (
            <button type="button" onClick={(event) => { if (event.nativeEvent.isTrusted) session.end(true); }}>{copy.lockApproval}</button>
          )}
        </>}
      </div>
    </section>
  );
}
