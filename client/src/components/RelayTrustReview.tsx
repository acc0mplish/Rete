import { useId } from "react";
import { moduleText, type ModuleLang } from "../lib/module-i18n";
import type { RelayReview } from "../lib/relay-trust-review";
import "./reteRelayReview.css";

export function RelayTrustReview({ kind, lang, checked, disabled, onChange }: {
  kind: RelayReview;
  lang: ModuleLang;
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  const reasonId = useId();
  const boundaryId = useId();
  const redesigned = import.meta.env?.VITE_RETE_REDESIGN === "1";

  if (!redesigned) {
    return (
      <div className="field" style={{ overflowWrap: "anywhere" }}>
        <div id={reasonId} className="field-hint" data-testid="relay-trust-reason">
          {moduleText(`relayReview.${kind}`, lang)}
        </div>
        <div id={boundaryId} className="field-hint">{moduleText("relayReview.boundary", lang)}</div>
        <label className="field-hint">
          <input
            type="checkbox"
            data-testid="relay-trust-confirm"
            aria-describedby={`${reasonId} ${boundaryId}`}
            checked={checked}
            disabled={disabled}
            onChange={(event) => onChange(event.currentTarget.checked)}
          />{" "}
          {moduleText("relayReview.confirm", lang)}
        </label>
      </div>
    );
  }

  return (
    <section
      className="rete-relay-review"
      role="alert"
      aria-labelledby={reasonId}
    >
      <div className="rete-relay-review__header">
        <span className="rete-relay-review__icon" aria-hidden="true">!</span>
        <p id={reasonId} className="rete-relay-review__reason" data-testid="relay-trust-reason">
          {moduleText(`relayReview.${kind}`, lang)}
        </p>
      </div>
      <p id={boundaryId} className="rete-relay-review__boundary">
        {moduleText("relayReview.boundary", lang)}
      </p>
      <label className="rete-relay-review__confirm">
        <input
          className="rete-relay-review__checkbox"
          type="checkbox"
          data-testid="relay-trust-confirm"
          aria-describedby={`${reasonId} ${boundaryId}`}
          checked={checked}
          disabled={disabled}
          onChange={(event) => onChange(event.currentTarget.checked)}
        />
        <span className="rete-relay-review__confirm-text">
          {moduleText("relayReview.confirm", lang)}
        </span>
      </label>
    </section>
  );
}
