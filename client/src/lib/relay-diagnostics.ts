import type { Problem } from "./api";
import type { OverlayPath, Symptom } from "./private-relay.ts";
import { relayCompatibility, type RelayCompatibilityObservation } from "./relay-compatibility.ts";
import { hasRelayUrlParts, isTcp443Address, validServer } from "./server-config.ts";

const UNSUPPORTED_RELAY_TRANSPORT_DETAIL =
  "전송 방식이 포함된 중계 주소는 지원하지 않습니다. TCP 443 전용 모드는 호환성 검토 전까지 사용할 수 없습니다. UDP가 허용된 환경에서 중계 주소를 호스트:포트 형식으로 입력하세요.";
const UNSUPPORTED_RELAY_TRANSPORT_PREFIX =
  "전송 방식이 포함된 중계 주소는 지원하지 않습니다.";

/** Accepts the legacy exact error and newer errors with the same leading sentence (but not legacy text with junk appended). */
function isUnsupportedRelayTransport(detail: string): boolean {
  if (detail === UNSUPPORTED_RELAY_TRANSPORT_DETAIL) return true;
  return detail.startsWith(UNSUPPORTED_RELAY_TRANSPORT_PREFIX)
    && !detail.startsWith(UNSUPPORTED_RELAY_TRANSPORT_DETAIL);
}

export function relayDiagnosis(
  problem: Problem | null | undefined,
): "dns" | "udp" | "trust" | "version" | "response" | "lost" | "transport" | "unknown" | null {
  switch (problem?.kind) {
    case "failed":
      return isUnsupportedRelayTransport(problem.detail) ? "transport" : null;
    case "certMismatch":
      return "trust";
    case "incompatible":
      return "version";
    case "serverLost":
      return "lost";
    case "serverUnreachable": {
      const { detail } = problem;
      if (typeof detail !== "string") return "unknown";
      if (detail.startsWith("중계 DNS 조회 실패 (")) return "dns";
      if (detail.startsWith("중계 UDP/QUIC 연결 시간 초과 (")) return "udp";
      if (
        detail.startsWith("중계 인증서를 확인할 수 없습니다 (") ||
        detail.startsWith("중계 QUIC/TLS 보안 연결 실패.") ||
        detail.startsWith("중계 TCP/QUIC/TLS 보안 연결 실패.")
      ) return "trust";
      if (
        detail.startsWith("중계 QUIC 연결 후 Rete 응답 시간 초과.") ||
        detail.startsWith("중계 TCP/QUIC 연결 후 Rete 응답 시간 초과.")
      ) return "response";
      return "unknown";
    }
    default:
      return null;
  }
}

export function lastRelayFailure(problem: Problem | null | undefined) {
  const diagnosis = relayDiagnosis(problem);
  return diagnosis === "unknown" || diagnosis === "transport" ? null : diagnosis;
}

export function relayFollowUp(
  observed: ReturnType<typeof lastRelayFailure>,
  symptom: Symptom,
  overlay: OverlayPath,
): ReturnType<typeof lastRelayFailure> {
  if (overlay === "unknown" && (symptom === "unknown" || symptom === observed)) return null;
  return observed;
}

export function relayDraftHint(address: string): "scheme" | "urlParts" | "port443" | null {
  if (isTcp443Address(address)) return null;
  if (address.includes("://")) return "scheme";
  if (hasRelayUrlParts(address)) return "urlParts";
  if (!validServer(address)) return null;
  const port = address.slice(address.lastIndexOf(":") + 1);
  return Number(port) === 443 ? "port443" : null;
}

export function relayDraftCompatibilityReason(address: string): "controller-unsupported" | null {
  return address.trimStart().toLowerCase().startsWith("tcp://") ? "controller-unsupported" : null;
}

type WebLoginObservation = "ready" | "authentication" | "unreachable";
type DirectObservation = "ready" | Extract<Problem["kind"],
  "pairingRequired" | "pairingFailed" | "pairingUnavailable" | "hostKeyChanged" |
  "peerIncompatible" | "serverTimeout"
>;

type RelayObservation = {
  problem?: Problem | null;
  outcome?: "ready" | "authentication";
};

export function observedRelayCompatibility(
  observed: RelayCompatibilityObservation,
  relay?: RelayObservation,
) {
  const diagnosis = relayDiagnosis(relay?.problem);
  return relayCompatibility({
    ...observed,
    version: diagnosis === "version" ? "incompatible" : observed.version,
    trust: diagnosis === "trust" && observed.trust !== "expired" ? "mismatch" : observed.trust,
    authentication: relay?.outcome === "authentication" ? "failed" : observed.authentication,
  });
}

function directReadiness(observed: DirectObservation | undefined) {
  switch (observed) {
    case "ready":
      return "ready";
    case "pairingRequired":
    case "pairingFailed":
    case "pairingUnavailable":
      return "authentication";
    case "hostKeyChanged":
      return "trust";
    case "peerIncompatible":
      return "version";
    case "serverTimeout":
      return "timeout";
    default:
      return "unknown";
  }
}

export function connectionReadiness(observed: {
  privateOnly?: boolean;
  webLogin?: WebLoginObservation;
  relay?: RelayObservation;
  direct?: DirectObservation;
  compatibility?: RelayCompatibilityObservation;
} = {}) {
  const webLogin = observed.webLogin;
  const problem = observed.relay?.problem;
  const diagnosis = relayDiagnosis(problem);
  const outcome = observed.relay?.outcome;
  return {
    policy: observed.privateOnly === true ? "private-only" : "configured",
    webLogin: webLogin === "ready" || webLogin === "authentication" || webLogin === "unreachable"
      ? webLogin : "unknown",
    relayUdp: diagnosis === "transport" ? "unknown" : problem
      ? diagnosis ?? "unknown"
      : outcome === "ready" || outcome === "authentication" ? outcome : "unknown",
    relayAddress: diagnosis === "transport" ? "unsupported-transport" : "unknown",
    direct: directReadiness(observed.direct),
    ...(observed.compatibility === undefined ? {} : {
      compatibility: observedRelayCompatibility({
        ...observed.compatibility,
        privateOnly: observed.privateOnly ?? observed.compatibility.privateOnly,
      }, observed.relay),
    }),
  } as const;
}
