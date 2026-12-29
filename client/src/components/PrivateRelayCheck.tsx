import { useId, useLayoutEffect, useState } from "react";
import type { Problem } from "../lib/api";
import { moduleText, type ModuleLang } from "../lib/module-i18n";
import { compareRelayAddress, overlayPathFrom, overlayPaths, relayAddressKind, relayPort, symptomFrom, symptoms, type OverlayPath, type Symptom } from "../lib/private-relay";
import { lastRelayFailure, relayFollowUp } from "../lib/relay-diagnostics";
import { hasRelayUrlParts } from "../lib/server-config";
import "./privateRelayCheck.css";

export function PrivateRelayCheck({ address, lang, web, problem, saved = false }: {
  address: string;
  lang: ModuleLang;
  web: boolean;
  problem?: Problem | null;
  saved?: boolean;
}) {
  const symptomId = useId();
  const overlayId = useId();
  const [symptom, setSymptom] = useState<Symptom>("unknown");
  const [overlayPath, setOverlayPath] = useState<OverlayPath>("unknown");
  const [enteredAddress, setEnteredAddress] = useState("");
  const [rejectedUrlParts, setRejectedUrlParts] = useState(false);
  const port = relayPort(address);
  const hasScheme = address.includes("://");
  const observed = port === null ? null : lastRelayFailure(problem);
  const followUp = relayFollowUp(observed, symptom, overlayPath);
  const addressKind = relayAddressKind(address);
  const literalDns = symptom === "dns" && (addressKind === "ipv4" || addressKind === "ipv6");

  useLayoutEffect(() => {
    setSymptom("unknown");
    setOverlayPath("unknown");
  }, [address, web]);

  useLayoutEffect(() => {
    setEnteredAddress("");
    setRejectedUrlParts(false);
  }, [address, web, saved]);

  function clearMatch() {
    setEnteredAddress("");
    setRejectedUrlParts(false);
  }

  return (
    <details className="private-relay-check" onToggle={(event) => {
      if (!event.currentTarget.open) {
        setSymptom("unknown");
        setOverlayPath("unknown");
        clearMatch();
      }
    }}>
      <summary>{moduleText("privateRelay.summary", lang)}</summary>
      {port === null ? (
        <>
          <p>{moduleText("privateRelay.invalid", lang)}</p>
          {hasScheme ? (
            <>
              <p>{moduleText("relayGuide.scheme", lang)}</p>
              <p>{moduleText("relayGuide.transport", lang)}</p>
            </>
          ) : hasRelayUrlParts(address) && <p>{moduleText("relayGuide.urlParts", lang)}</p>}
        </>
      ) : (
        <>
          <p>{moduleText(web ? "privateRelay.web" : "privateRelay.desktop", lang)}</p>
          <p>{moduleText("privateRelay.port", lang)} {port}</p>
          {addressKind !== null && <p>{moduleText(`privateRelay.address.${addressKind}`, lang)}</p>}
          {port === 443 && <p>{moduleText("relayGuide.port443", lang)}</p>}
          <p>{moduleText("privateRelay.paths", lang)}</p>
          {observed !== null && <p role="status">{moduleText(`privateRelay.observed.${observed}`, lang)}</p>}
          <label htmlFor={symptomId}>{moduleText("privateRelay.symptom", lang)}</label>
          <select id={symptomId} value={symptom} onChange={(event) => {
            setSymptom(symptomFrom(event.currentTarget.value));
          }}>
            {symptoms.map((option) => (
              <option key={option} value={option}>{moduleText(`privateRelay.option.${option}`, lang)}</option>
            ))}
          </select>
          <p aria-live="polite">{moduleText(literalDns ? "privateRelay.advice.literalDns" : `privateRelay.advice.${symptom}`, lang)}</p>
          <label htmlFor={overlayId}>{moduleText("privateRelay.overlayLabel", lang)}</label>
          <select id={overlayId} value={overlayPath} onChange={(event) => {
            setOverlayPath(overlayPathFrom(event.currentTarget.value));
            clearMatch();
          }}>
            {overlayPaths.map((option) => (
              <option key={option} value={option}>{moduleText(`privateRelay.overlayOption.${option}`, lang)}</option>
            ))}
          </select>
          {saved && !web && overlayPath !== "unknown" && (
            <div className="private-relay-match">
              <label>
                {moduleText("privateRelay.match.label", lang)}
                <input
                  type="text"
                  data-testid="relay-match-input"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  value={enteredAddress}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    const rejected = hasRelayUrlParts(value);
                    setEnteredAddress(rejected ? "" : value);
                    setRejectedUrlParts(rejected);
                  }}
                  onPaste={(event) => {
                    if (!hasRelayUrlParts(event.clipboardData.getData("text/plain"))) return;
                    event.preventDefault();
                    setEnteredAddress("");
                    setRejectedUrlParts(true);
                  }}
                />
              </label>
              <span aria-live="polite" data-testid="relay-match-result">
                {rejectedUrlParts
                  ? moduleText("relayGuide.urlParts", lang)
                  : moduleText(enteredAddress === ""
                    ? "privateRelay.match.hint"
                    : `privateRelay.match.${compareRelayAddress(address, enteredAddress)}`, lang)}
              </span>
              <button type="button" data-testid="relay-match-clear" onClick={clearMatch}>
                {moduleText("privateRelay.match.clear", lang)}
              </button>
            </div>
          )}
          <p aria-live="polite">{moduleText(`privateRelay.overlayAdvice.${overlayPath}`, lang)}</p>
          {followUp !== null && (
            <p aria-live="polite" data-testid="relay-follow-up">{moduleText(`privateRelay.followUp.${followUp}`, lang)}</p>
          )}
          <p>{moduleText("privateRelay.overlayBoundary", lang)}</p>
        </>
      )}
    </details>
  );
}
