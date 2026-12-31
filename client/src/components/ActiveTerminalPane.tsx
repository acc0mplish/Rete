// Active split terminal pane: hosts the existing xterm of one terminal session.
// The terminal is attached to this pane only while this exact session is the store's visible,
// live and open foreground terminal; otherwise the pane shows the localized target and state.
// Focus is only ever given to the terminal by an explicit user action, never automatically.
import { useCallback, useLayoutEffect, useRef } from "react";
import { useSession, useSessionTitle, useStore } from "../lib/store";
import type { TerminalSession } from "../lib/terminal";
import "./splitInteraction.css";

type Lang = "ko" | "en";

interface Copy {
  region: string;
  target: string;
  focus: string;
  returnLabel: string;
  permission: string;
  permissionDetail: string;
  assignee: string;
  resumeApproval: string;
  opening: string;
  choosing: string;
  exited: string;
  exitedCode: (code: number) => string;
  failed: string;
  inactive: string;
  states: Readonly<Record<string, string>>;
}

const COPY: Record<Lang, Copy> = {
  ko: {
    region: "분할 터미널",
    target: "대상",
    focus: "터미널 포커스",
    returnLabel: "돌아가기",
    permission: "터미널 접근 권한 없음",
    permissionDetail: "이 터미널을 사용할 권한이 더 이상 없습니다.",
    assignee: "담당자",
    resumeApproval: "호스트 승인 후 재개 가능",
    opening: "터미널을 여는 중",
    choosing: "터미널을 선택하는 중",
    exited: "터미널이 종료됨",
    exitedCode: (code) => `터미널이 종료됨 (종료 코드 ${code})`,
    failed: "터미널을 열 수 없음",
    inactive: "터미널이 현재 화면에 표시되어 있지 않습니다.",
    states: {
      connecting: "연결 중",
      waiting: "상대방을 기다리는 중",
      reconnecting: "다시 연결 중",
      live: "연결됨",
      closed: "연결 끊김",
    },
  },
  en: {
    region: "Split terminal",
    target: "Target",
    focus: "Focus terminal",
    returnLabel: "Return",
    permission: "No permission for this terminal",
    permissionDetail: "You no longer have permission to use this terminal.",
    assignee: "Assignee",
    resumeApproval: "Resume depends on host approval",
    opening: "Opening terminal",
    choosing: "Choosing a terminal",
    exited: "Terminal exited",
    exitedCode: (code) => `Terminal exited (exit code ${code})`,
    failed: "Could not open the terminal",
    inactive: "The terminal is not shown in the current view.",
    states: {
      connecting: "Connecting",
      waiting: "Waiting for the other device",
      reconnecting: "Reconnecting",
      live: "Connected",
      closed: "Disconnected",
    },
  },
};

type StatusKind = "permission" | "session" | "terminal" | "inactive";

interface InactiveStatus {
  kind: StatusKind;
  text: string;
  detail?: string;
}

/** Why the terminal is not mounted here, using only the session's own fields. */
function inactiveStatus(session: TerminalSession, copy: Copy): InactiveStatus {
  if (session.assignmentDenied) {
    return { kind: "permission", text: copy.permission, detail: copy.permissionDetail };
  }
  if (session.state !== "live") {
    return { kind: "session", text: copy.states[session.state] ?? copy.inactive };
  }
  switch (session.termState) {
    case "opening":
      return { kind: "terminal", text: copy.opening };
    case "choosing":
      return { kind: "terminal", text: copy.choosing };
    case "exited":
      return {
        kind: "terminal",
        text: session.exitCode !== null ? copy.exitedCode(session.exitCode) : copy.exited,
      };
    case "failed":
      return { kind: "terminal", text: copy.failed };
    default:
      return { kind: "inactive", text: copy.inactive };
  }
}

export function ActiveTerminalPane({ session, lang, onReturn }: {
  session: TerminalSession;
  lang: "ko" | "en";
  onReturn: () => void;
}) {
  useSession(session);
  const title = useSessionTitle(session);
  // This pane may host the terminal only while the store still holds this exact session object
  // as the foreground tab, outside the parked strip and with the console visible.
  const foreground = useStore(
    (st) =>
      st.sessions.includes(session) &&
      st.sessions.find((x) => x.id === session.id) === session &&
      st.view === session.id &&
      !st.parkedTabs.includes(session) &&
      !st.consoleHidden,
  );
  const mounted =
    foreground && !session.assignmentDenied && session.state === "live" && session.termState === "open";
  const hostRef = useRef<HTMLDivElement>(null);
  const copy = COPY[lang];
  const owner = session.splitOwnerLabel;
  // Shown only while inactive and disconnected; approval is not implied or requested here.
  const resumeApproval = !mounted && session.state === "closed"
    && !session.assignmentDenied && session.hasResumeCandidate;

  // Attach the real xterm only while this pane is the active split terminal. The pane never
  // changes visibility flags or sends anything itself; TerminalSession keeps ownership.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!mounted || !host) return;
    session.attach(host);
    return () => {
      session.detach();
    };
  }, [session, mounted]);

  // Explicit user focus only: never called from an effect, and only while the terminal is mounted.
  const focusTerminal = useCallback(() => {
    if (mounted && hostRef.current) session.focus();
  }, [mounted, session]);

  const status = mounted ? null : inactiveStatus(session, copy);

  return (
    <div data-testid="split-live-terminal" className="split-live-terminal">
      <div className="split-live-bar">
        <div className="split-live-target" title={title}>
          <span className="split-live-target-label">{copy.target}</span>
          <span className="split-live-title" title={title}>
            {title}
          </span>
        </div>
        {owner && (
          <span
            className="split-live-owner"
            title={`${copy.assignee}: ${owner}`}
            style={{
              display: "inline-block",
              maxWidth: "16ch",
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              verticalAlign: "middle",
            }}
          >
            {copy.assignee}: {owner}
          </span>
        )}
        <div className="split-live-actions">
          {mounted && (
            <button type="button" className="split-live-focus" onClick={focusTerminal}>
              {copy.focus}
            </button>
          )}
          <button type="button" className="split-live-return" onClick={onReturn}>
            {copy.returnLabel}
          </button>
        </div>
      </div>
      {mounted ? (
        <div ref={hostRef} className="split-live-host" onMouseDown={focusTerminal} />
      ) : (
        status && (
          <div
            className={`split-live-inactive split-live-inactive-${status.kind}`}
            data-status={status.kind}
            data-session-state={session.state}
            data-term-state={session.termState}
            role="status"
            aria-live="polite"
          >
            <p className="split-live-status">{status.text}</p>
            {status.detail && <p className="split-live-detail">{status.detail}</p>}
            {resumeApproval && <p className="split-live-resume">{copy.resumeApproval}</p>}
          </div>
        )
      )}
    </div>
  );
}
