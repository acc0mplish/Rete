import { useId } from "react";
import { moduleText, type ModuleLang } from "../lib/module-i18n";
import type { RelayReview } from "../lib/relay-trust-review";

export function RelayTrustReview({ kind, lang, checked, disabled, onChange }: {
  kind: RelayReview;
  lang: ModuleLang;
  checked: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  const reasonId = useId();
  const boundaryId = useId();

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
