import { useId, useLayoutEffect, useState } from "react";
import { moduleText, type ModuleLang } from "../lib/module-i18n";
import { relayPort, symptomFrom, symptoms, type Symptom } from "../lib/private-relay";
import "./privateRelayCheck.css";

export function PrivateRelayCheck({ address, lang, web }: {
  address: string;
  lang: ModuleLang;
  web: boolean;
}) {
  const symptomId = useId();
  const [symptom, setSymptom] = useState<Symptom>("unknown");
  const port = relayPort(address);

  useLayoutEffect(() => {
    setSymptom("unknown");
  }, [address]);

  return (
    <details className="private-relay-check" onToggle={(event) => {
      if (!event.currentTarget.open) setSymptom("unknown");
    }}>
      <summary>{moduleText("privateRelay.summary", lang)}</summary>
      {port === null ? (
        <p>{moduleText("privateRelay.invalid", lang)}</p>
      ) : (
        <>
          <p>{moduleText(web ? "privateRelay.web" : "privateRelay.desktop", lang)}</p>
          <p>{moduleText("privateRelay.port", lang)} {port}</p>
          <p>{moduleText("privateRelay.paths", lang)}</p>
          <label htmlFor={symptomId}>{moduleText("privateRelay.symptom", lang)}</label>
          <select id={symptomId} value={symptom} onChange={(event) => {
            setSymptom(symptomFrom(event.currentTarget.value));
          }}>
            {symptoms.map((option) => (
              <option key={option} value={option}>{moduleText(`privateRelay.option.${option}`, lang)}</option>
            ))}
          </select>
          <p aria-live="polite">{moduleText(`privateRelay.advice.${symptom}`, lang)}</p>
        </>
      )}
    </details>
  );
}
