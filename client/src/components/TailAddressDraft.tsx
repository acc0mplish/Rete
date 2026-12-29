import { useId, useRef, useState } from "react";
import { moduleText, type ModuleLang } from "../lib/module-i18n";
import { tailDraftAddress } from "../lib/private-relay";
import "./tailAddressDraft.css";

const defaultPort = "7383";

export function TailAddressDraft({ lang, busy, onApply }: {
  lang: ModuleLang;
  busy: boolean;
  onApply: (address: string) => void;
}) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState("");
  const [port, setPort] = useState(defaultPort);
  const preview = open ? tailDraftAddress(host, port) : null;

  function close() {
    setOpen(false);
    setHost("");
    setPort(defaultPort);
    opener.current?.focus();
  }

  return (
    <div className="tail-address-draft" onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) close();
      } else if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}>
      <button
        ref={opener}
        type="button"
        className="ghost-btn small"
        data-testid="tail-open"
        aria-expanded={open}
        disabled={busy}
        onClick={() => open ? close() : setOpen(true)}
      >
        {moduleText("tailAddressDraft.open", lang)}
      </button>
      {open && (
        <div className="tail-address-draft-fields">
          <p id={`${id}-hint`} className="field-hint">{moduleText("tailAddressDraft.hint", lang)}</p>
          <label className="field-label" htmlFor={`${id}-host`}>{moduleText("tailAddressDraft.host", lang)}</label>
          <input
            id={`${id}-host`}
            data-testid="tail-host"
            className="text-input mono"
            value={host}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-describedby={`${id}-hint`}
            disabled={busy}
            onChange={(event) => setHost(event.target.value)}
          />
          <label className="field-label" htmlFor={`${id}-port`}>{moduleText("privateRelay.port", lang)}</label>
          <input
            id={`${id}-port`}
            data-testid="tail-port"
            className="text-input mono"
            value={port}
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
            onChange={(event) => setPort(event.target.value)}
          />
          <div aria-live="polite">
            {preview !== null && (
              <div>
                {moduleText("tailAddressDraft.preview", lang)} <code data-testid="tail-preview">{preview}</code>
              </div>
            )}
          </div>
          <div className="tail-address-draft-actions">
            <button
              type="button"
              className="ghost-btn small"
              data-testid="tail-apply"
              disabled={busy || preview === null}
              onClick={() => {
                if (busy || preview === null) return;
                close();
                onApply(preview);
              }}
            >
              {moduleText("tailAddressDraft.apply", lang)}
            </button>
            <button type="button" className="ghost-btn small" data-testid="tail-cancel" disabled={busy} onClick={close}>
              {moduleText("tailAddressDraft.cancel", lang)}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
