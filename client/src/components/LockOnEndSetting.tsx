import { useEffect, useId, useState } from "react";
import en from "../locales/en.ts";
import { ko } from "../locales/ko.ts";
import { lockOnEndPolicy } from "../lib/lockOnEndPolicy.ts";

function settingText(key: "lockOnEnd.title" | "lockOnEnd.hint", lang: "ko" | "en"): string {
  const text = lang === "ko" ? ko[key] : en[key];
  return typeof text === "string" ? text : en[key];
}

export function LockOnEndSetting({ checked, rule, onChange, lang }: {
  checked: boolean;
  rule?: unknown;
  onChange: (on: boolean) => void;
  lang: "ko" | "en";
}) {
  const id = useId();
  const { locked, mismatch, description } = lockOnEndPolicy(rule, checked, lang);
  const [pending, setPending] = useState<boolean | null>(null);
  useEffect(() => {
    if (pending === null) return;
    if (locked || checked === pending) {
      setPending(null);
      return;
    }
    const timer = window.setTimeout(() => setPending(null), 5000);
    return () => clearTimeout(timer);
  }, [checked, locked, pending]);

  return (
    <div
      className={`row ${locked ? "disabled" : ""}`}
      data-testid="lock-on-end-setting"
      data-lock-mismatch={mismatch ? "true" : undefined}
    >
      <div className="row-text">
        <label className="row-title" htmlFor={id}>{settingText("lockOnEnd.title", lang)}</label>
        <div className="row-desc" id={`${id}-hint`}>{settingText("lockOnEnd.hint", lang)}</div>
        {locked && (
          <div className="row-desc" id={`${id}-policy`} data-testid="lock-on-end-policy" style={{ overflowWrap: "anywhere" }}>
            {description}
          </div>
        )}
      </div>
      <div className="row-control">
        <input
          id={id}
          type="checkbox"
          {...{ switch: "" }}
          role="switch"
          aria-describedby={locked ? `${id}-hint ${id}-policy` : `${id}-hint`}
          className="switch"
          checked={locked ? checked : pending ?? checked}
          disabled={locked}
          onChange={(event) => {
            if (locked) return;
            const on = event.currentTarget.checked;
            setPending(on);
            onChange(on);
          }}
        />
      </div>
    </div>
  );
}
