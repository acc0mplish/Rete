export const cleanupComponents = ["input", "transfer", "grant"] as const;
type Component = typeof cleanupComponents[number];
type Reason = "awaiting-host" | "host-unavailable" | "cleanup-incomplete" | "awaiting-receipt" | "confirmed";
type CleanupState = "pending" | "confirmed";

export type SupportTerminationRow = {
  id: string;
  siteId: string;
  transport: "direct" | "relay";
} & (
  | { state: "active" }
  | { state: "pending" | "unreached" | "terminated"; reason: Reason; cleanup: Record<Component, CleanupState> }
);

export const terminationCopy = {
  en: {
    title: "Support sessions", empty: "No support sessions",
    direct: "Direct", relay: "Relay", active: "Active", pending: "Pending",
    unreached: "Pending", terminated: "Terminated", reconnect: "Reconnect blocked",
    "awaiting-host": "Waiting for host cleanup", "host-unavailable": "Host unavailable",
    "cleanup-incomplete": "Some cleanup is still pending",
    "awaiting-receipt": "Waiting for receipt verification", confirmed: "Confirmed",
    input: "Pending inputs", transfer: "Ongoing transfers", grant: "Temporary grants",
  },
  ko: {
    title: "지원 세션", empty: "지원 세션 없음",
    direct: "직접 연결", relay: "중계 연결", active: "활성", pending: "대기",
    unreached: "대기", terminated: "종료됨", reconnect: "재접속 차단",
    "awaiting-host": "호스트 정리 대기", "host-unavailable": "호스트에 연결할 수 없음",
    "cleanup-incomplete": "일부 항목 정리 대기",
    "awaiting-receipt": "영수증 검증 대기", confirmed: "확인됨",
    input: "대기 입력", transfer: "진행 중 전송", grant: "임시 권한",
  },
};

export function describeTermination(row: SupportTerminationRow, language: keyof typeof terminationCopy) {
  const labels = terminationCopy[language];
  const base = { transport: labels[row.transport], status: labels[row.state] };
  if (row.state === "active") return { ...base, reason: undefined, reconnect: undefined, cleanup: undefined };
  return {
    ...base,
    reason: labels[row.reason],
    reconnect: labels.reconnect,
    cleanup: cleanupComponents.map(component => ({
      component,
      label: labels[component],
      status: labels[row.cleanup[component]],
    })),
  };
}

export type SupportTerminationProjection = Exclude<SupportTerminationRow, { state: "active" }> & {
  stopId: string;
};

export function describeTerminationPair(
  host: SupportTerminationProjection,
  operator: SupportTerminationProjection,
  language: keyof typeof terminationCopy,
) {
  if (host.id !== operator.id || host.stopId !== operator.stopId || host.siteId !== operator.siteId ||
      host.transport !== operator.transport || host.state !== operator.state || host.reason !== operator.reason ||
      cleanupComponents.some(component => host.cleanup[component] !== operator.cleanup[component])) {
    return null;
  }
  return {
    stopId: host.stopId,
    host: describeTermination(host, language),
    operator: describeTermination(operator, language),
  };
}
