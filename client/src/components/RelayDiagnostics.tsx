import type { Problem } from "../lib/api";
import { moduleText, type ModuleLang } from "../lib/module-i18n";
import { relayDiagnosis, relayDraftHint } from "../lib/relay-diagnostics";
import "./relayDiagnostics.css";

export function RelayDiagnostics({ problem, lang, web }: {
  problem: Problem | null | undefined;
  lang: ModuleLang;
  web: boolean;
}) {
  const diagnosis = relayDiagnosis(problem);
  if (diagnosis === null) return null;

  return (
    <details className="relay-diagnostics">
      <summary>{moduleText("relayGuide.summary", lang)}</summary>
      <p>{moduleText(`relayGuide.${diagnosis}`, lang)}</p>
      <p>{moduleText(web ? "relayGuide.web" : "relayGuide.desktop", lang)}</p>
    </details>
  );
}

export function RelayDraftHint({ address, lang }: { address: string; lang: ModuleLang }) {
  const hint = relayDraftHint(address);
  if (hint === null) return null;

  return <div className="field-hint">{moduleText(`relayGuide.${hint}`, lang)}</div>;
}
