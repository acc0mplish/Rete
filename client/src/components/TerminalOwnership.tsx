import { useId, useSyncExternalStore } from "react";
import { useLang, type Lang } from "../lib/i18n";
import {
  createTerminalLifecycle, type LifecycleSummary, type TerminalOwnershipController,
  type TerminationReason,
} from "../lib/terminal-lifecycle";
import styles from "./terminalOwnership.css?inline";

const copy = {
  en: {
    title: "Terminal ownership",
    assignee: "Assignee",
    organization: "Organization",
    target: "Target",
    generation: "Approval generation",
    summary: "Approval, start, and end summary",
    approved: "Approved",
    started: "Started",
    ended: "Ended",
    resumed: "Resumed",
    phase: {
      approved: "Approved. The session has not started.",
      active: "Session active.",
      disconnected: "Disconnected. Resume is available when ownership matches.",
      resuming: "Disconnected. Waiting for the host's resume response.",
    },
    endedReason: {
      terminated: "Session terminated.",
      expired: "Approval expired. The session is terminated.",
      revoked: "Access revoked. The session is terminated.",
      hostEnded: "The host ended the session.",
    },
    reason: {
      terminated: "Terminated",
      expired: "Expired",
      revoked: "Revoked",
      hostEnded: "Host ended",
    },
  },
  ko: {
    title: "터미널 담당자",
    assignee: "담당자",
    organization: "조직",
    target: "대상",
    generation: "승인 세대",
    summary: "승인·시작·종료 요약",
    approved: "승인",
    started: "시작",
    ended: "종료",
    resumed: "재개",
    phase: {
      approved: "승인되었습니다. 세션은 아직 시작되지 않았습니다.",
      active: "세션이 활성 상태입니다.",
      disconnected: "연결이 끊어졌습니다. 담당자와 승인 정보가 일치하면 재개할 수 있습니다.",
      resuming: "연결이 끊어졌습니다. 호스트의 재개 응답을 기다리는 중입니다.",
    },
    endedReason: {
      terminated: "세션이 종료되었습니다.",
      expired: "승인이 만료되어 세션이 종료되었습니다.",
      revoked: "접근이 회수되어 세션이 종료되었습니다.",
      hostEnded: "호스트가 세션을 종료했습니다.",
    },
    reason: {
      terminated: "종료",
      expired: "만료",
      revoked: "회수",
      hostEnded: "호스트 종료",
    },
  },
} satisfies Record<Lang, {
  title: string;
  assignee: string;
  organization: string;
  target: string;
  generation: string;
  summary: string;
  approved: string;
  started: string;
  ended: string;
  resumed: string;
  phase: Record<"approved" | "active" | "disconnected" | "resuming", string>;
  endedReason: Record<TerminationReason, string>;
  reason: Record<TerminationReason, string>;
}>;

const unavailable = createTerminalLifecycle({
  assigneeId: "unavailable",
  organizationId: "unavailable",
  targetId: "unavailable",
  approvalGeneration: 1,
});

function summaryLine(entry: LifecycleSummary, messages: (typeof copy)[Lang]) {
  return (
    <>
      <strong>{messages[entry.kind]}</strong>
      <span>{messages.generation} {entry.binding.approvalGeneration}</span>
      <span>{messages.assignee} {entry.binding.assigneeId}</span>
      {entry.kind === "started" && entry.resumed && <span>{messages.resumed}</span>}
      {entry.kind === "ended" && <span>{messages.reason[entry.reason]}</span>}
    </>
  );
}

export default function TerminalOwnership({ controller }: { controller?: TerminalOwnershipController }) {
  const messages = copy[useLang()];
  const titleId = useId();
  const summaryId = useId();
  const source = controller ?? unavailable;
  const snapshot = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
  if (!controller) return null;
  const status = snapshot.phase === "terminated"
    ? messages.endedReason[snapshot.endReason ?? "terminated"]
    : messages.phase[snapshot.phase];

  return (
    <section className="rete-terminal-ownership" aria-labelledby={titleId} data-testid="terminal-ownership">
      <style>{styles}</style>
      <h2 id={titleId} className="rete-terminal-ownership-title">{messages.title}</h2>
      <dl className="rete-terminal-ownership-fields">
        <dt>{messages.assignee}</dt>
        <dd data-testid="terminal-owner-assignee">{snapshot.ownership.binding.assigneeId}</dd>
        <dt>{messages.organization}</dt>
        <dd>{snapshot.ownership.binding.organizationId}</dd>
        <dt>{messages.target}</dt>
        <dd>{snapshot.ownership.binding.targetId}</dd>
        <dt>{messages.generation}</dt>
        <dd>{snapshot.ownership.binding.approvalGeneration}</dd>
      </dl>
      <div
        className="rete-terminal-ownership-status"
        role="status"
        aria-live="polite"
        data-testid="terminal-session-status"
      >
        {status}
      </div>
      <section className="rete-terminal-ownership-summary" aria-labelledby={summaryId}>
        <h3 id={summaryId}>{messages.summary}</h3>
        <ol className="rete-terminal-ownership-summary-list" data-testid="terminal-ownership-summary">
          {snapshot.summaries.map((entry, index) => (
            <li key={`${index}-${entry.kind}`}>{summaryLine(entry, messages)}</li>
          ))}
        </ol>
      </section>
    </section>
  );
}
