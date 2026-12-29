import { useId } from "react";
import { recoveryView, type RecoveryLanguage } from "../lib/recovery-view.ts";
import type { RecoveryState } from "../lib/recovery-window.ts";
import "./recoveryStatus.css";

export default function RecoveryStatus({ state, lang, onRestore }: {
  state: RecoveryState;
  lang: RecoveryLanguage;
  onRestore: () => void;
}) {
  const titleId = useId();
  const view = recoveryView(state, lang);
  if (!view) return null;

  return (
    <section className="recovery-status" lang={lang} aria-labelledby={titleId}>
      <h2 id={titleId}>{view.title}</h2>
      {view.blurred && <div className="recovery-status-preview" aria-hidden="true" />}
      <div role="status">
        <p>{view.message}</p>
        {view.detail && <p>{view.detail}</p>}
      </div>
      {view.elapsed && <p role="timer">{view.elapsed}</p>}
      {view.action && (
        <button type="button" onClick={event => {
          if (event.nativeEvent.isTrusted) onRestore();
        }}>{view.action}</button>
      )}
    </section>
  );
}
