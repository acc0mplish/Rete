import type { Problem } from "../lib/api";
import { moduleText, type ModuleLang } from "../lib/module-i18n";
import type { RelayCompatibilityObservation, RelayCompatibilityReason } from "../lib/relay-compatibility";
import { observedRelayCompatibility, relayDiagnosis, relayDraftCompatibilityReason, relayDraftHint } from "../lib/relay-diagnostics";
import "./relayDiagnostics.css";

const compatibilityCopy: Record<RelayCompatibilityReason, Record<ModuleLang, string>> = {
  "policy-denied": { en: "Public relays are blocked by policy.", ko: "정책에 따라 공개 중계를 사용할 수 없습니다." },
  "device-unsupported": { en: "The device does not support TCP-only relay.", ko: "기기가 TCP 전용 중계를 지원하지 않습니다." },
  "controller-unsupported": {
    en: "This version of the controller does not support TCP-only relay. Both the host and the private relay would also need to support it.",
    ko: "이 버전의 제어기는 TCP 전용 중계를 지원하지 않습니다. 이 방식을 사용하려면 호스트와 전용 중계도 모두 지원해야 합니다.",
  },
  "host-unsupported": { en: "The host does not support TCP-only relay.", ko: "호스트가 TCP 전용 중계를 지원하지 않습니다." },
  "server-unsupported": { en: "The server does not support TCP-only relay.", ko: "서버가 TCP 전용 중계를 지원하지 않습니다." },
  "version-incompatible": { en: "The relay version is incompatible.", ko: "중계 버전이 호환되지 않습니다." },
  "trust-expired": { en: "Relay trust has expired.", ko: "중계 신뢰가 만료되었습니다." },
  "trust-mismatch": { en: "Relay trust verification failed.", ko: "중계 신뢰 확인에 실패했습니다." },
  "authentication-failed": { en: "Relay authentication failed.", ko: "중계 인증에 실패했습니다." },
  "evidence-missing": { en: "TCP-only relay compatibility is unconfirmed.", ko: "TCP 전용 중계 호환성이 확인되지 않았습니다." },
  "spec-review-required": { en: "TCP-only relay is disabled pending specification review.", ko: "규격 검토 전까지 TCP 전용 중계는 비활성 상태입니다." },
};

export function RelayDiagnostics({ problem, lang, web, compatibility }: {
  problem: Problem | null | undefined;
  lang: ModuleLang;
  web: boolean;
  compatibility?: RelayCompatibilityObservation;
}) {
  const diagnosis = relayDiagnosis(problem);
  const result = compatibility && observedRelayCompatibility(compatibility, { problem });
  const showCompatibility = result && result.verdict !== "not-requested";
  if (diagnosis === null && !showCompatibility) return null;

  return (
    <details className="relay-diagnostics">
      <summary>{moduleText("relayGuide.summary", lang)}</summary>
      {diagnosis !== null && <p>{moduleText(`relayGuide.${diagnosis}`, lang)}</p>}
      <p>{moduleText(web ? "relayGuide.web" : "relayGuide.desktop", lang)}</p>
      {showCompatibility && (
        <ul aria-label={lang === "ko" ? "TCP 전용 중계 호환성" : "TCP-only relay compatibility"}
          data-relay-compatibility={result.verdict}>
          {result.reasons.map((reason) => (
            <li key={reason} data-relay-reason={reason}>{compatibilityCopy[reason][lang]}</li>
          ))}
        </ul>
      )}
    </details>
  );
}

export function RelayDraftHint({ address, lang }: { address: string; lang: ModuleLang }) {
  const hint = relayDraftHint(address);
  if (hint === null) return null;
  const reason = relayDraftCompatibilityReason(address);
  return (
    <>
      <div className="field-hint">{moduleText(`relayGuide.${hint}`, lang)}</div>
      {reason !== null && (
        <div className="field-hint" data-relay-reason={reason}>
          {compatibilityCopy[reason][lang]}
        </div>
      )}
    </>
  );
}
