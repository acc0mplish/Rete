import { useEffect, useId, useSyncExternalStore } from "react";
import { recoveryView, type RecoveryLanguage } from "../lib/recovery-view.ts";
import type { RecoverySession, RecoverySessionState } from "../lib/recovery-session.ts";
import "./management/klic.css";
import "./recoveryStatus.css";

const overlayCopy = {
  en: {
    waiting: "The previous view can be restored after a verified reconnection.",
    restoring: "View recovery allowed. Waiting for a verified connection.",
    revoked: "Session approval was withdrawn. Ask the host to approve again.",
  },
  ko: {
    waiting: "재연결이 확인되면 이전 보기 설정을 복구할 수 있습니다.",
    restoring: "보기 복구에 동의했습니다. 재연결 확인을 기다리는 중입니다.",
    revoked: "세션 승인이 회수되었습니다. 호스트에게 다시 승인을 요청하세요.",
  },
};

export function SessionRecoveryStatus({ recovery, lang }: {
  recovery: RecoverySession;
  lang: RecoveryLanguage;
}) {
  const state = useSyncExternalStore(recovery.subscribe, recovery.getSnapshot);
  const pending = state.phase === "waiting" || state.phase === "restoring";
  useEffect(() => {
    recovery.refresh();
    if (!pending) return;
    const timer = window.setInterval(recovery.refresh, 100);
    return () => window.clearInterval(timer);
  }, [recovery, pending]);
  return <RecoveryStatus state={state} lang={lang} onRestore={recovery.requestRestore} overlay />;
}

export default function RecoveryStatus({ state, lang, onRestore, overlay = false }: {
  state: RecoverySessionState;
  lang: RecoveryLanguage;
  onRestore?: () => void;
  overlay?: boolean;
}) {
  const titleId = useId();
  const view = recoveryView(state.phase === "revoked" ? { phase: "blocked", reason: "approval" } : state, lang);
  if (!view) return null;

  const text = overlayCopy[lang];
  const message = state.phase === "revoked" ? text.revoked
    : overlay && (state.phase === "waiting" || state.phase === "restoring") ? text[state.phase]
    : view.message;

  return (
    <section className="recovery-status" lang={lang} aria-labelledby={titleId}>
      <h2 id={titleId}>{view.title}</h2>
      {!overlay && view.blurred && <div className="recovery-status-preview" aria-hidden="true" />}
      <div role="status">
        <p>{message}</p>
        {view.detail && <p>{view.detail}</p>}
      </div>
      {view.elapsed && <p role="timer">{view.elapsed}</p>}
      {view.action && onRestore && (
        <button type="button" onClick={event => {
          if (event.nativeEvent.isTrusted) onRestore();
        }}>{view.action}</button>
      )}
    </section>
  );
}
