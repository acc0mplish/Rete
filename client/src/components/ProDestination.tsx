// Pro 화면의 연결·그룹 세션·최근 연결 목적지. 모든 내용은 실제 store와 전달된 노드에서만 가져온다.
import type { ReactNode } from "react";
import { showGrid, store, useSessionTitle, useStore, type Session } from "../lib/store";
import { ConnectCard } from "./ConnectCard";
import { IconGrid, IconMonitor, IconTerminal } from "./Icons";
import "./proDestination.css";

export type ProDestinationPage = "connect" | "groups" | "recent";

type ProDestinationProps = {
  page: ProDestinationPage;
  lang: "ko" | "en";
  onHome: () => void;
  history: ReactNode;
};

const SECTION_IDS: Record<ProDestinationPage, string> = {
  connect: "rete-connect",
  groups: "rete-groups",
  recent: "rete-recent",
};

function destinationTitle(page: ProDestinationPage, ko: boolean, draftMode: string): string {
  if (page === "connect") {
    return draftMode === "terminal"
      ? (ko ? "원격 CLI" : "Remote CLI")
      : (ko ? "원격 데스크탑" : "Remote desktop");
  }
  if (page === "groups") return ko ? "그룹 세션" : "Group sessions";
  return ko ? "최근 연결" : "Recent connections";
}

function modeLabel(mode: string, ko: boolean): string {
  return mode === "terminal"
    ? (ko ? "원격 CLI" : "Remote CLI")
    : (ko ? "원격 데스크탑" : "Remote desktop");
}

export function ProDestination({ page, lang, onHome, history }: ProDestinationProps) {
  const ko = lang === "ko";
  const draftMode = useStore((s) => s.draft.mode);
  const title = destinationTitle(page, ko, draftMode);
  const hasHistory = history !== null && history !== undefined && history !== false && history !== "";
  return (
    <section
      className="pro-destination"
      data-page={page}
      data-mode={draftMode}
      data-testid="pro-destination"
      id={SECTION_IDS[page]}
      tabIndex={-1}
      aria-labelledby="pro-destination-title"
    >
      <header className="pro-destination-head">
        <button type="button" className="ghost-btn small pro-destination-home" onClick={onHome}>
          <span aria-hidden="true">←</span>
          <span>{ko ? "홈" : "Home"}</span>
        </button>
        <h1 id="pro-destination-title" className="pro-destination-title">{title}</h1>
      </header>
      {page === "connect" && (
        <div className="rete-col rete-col-connect">
          {draftMode === "terminal" && (
            <div className="pro-cli-intro">
              <IconTerminal size={22} aria-hidden="true" />
              <span>{ko ? "상대 PC의 제어 코드를 입력해 터미널 세션을 시작하세요." : "Enter the remote PC’s control code to start a terminal session."}</span>
            </div>
          )}
          <ConnectCard compact />
        </div>
      )}
      {page === "groups" && <GroupsDestination ko={ko} />}
      {page === "recent" && (
        <div className="rete-history">
          {hasHistory ? history : (
            <p className="pro-destination-empty" role="status">
              {ko
                ? "최근 연결 기록이 비활성화되어 있습니다. 설정에서 로컬 기록을 켜면 최근 연결이 여기에 표시됩니다."
                : "Recent history is disabled. Turn on local history in Settings to see recent connections here."}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function GroupsDestination({ ko }: { ko: boolean }) {
  const sessions = useStore((s) => s.sessions);
  const parkedTabs = useStore((s) => s.parkedTabs);
  const view = useStore((s) => s.view);
  const gridAvailable = useStore(showGrid);
  // HomeView의 활성 세션 목록과 같은 기준: 보관된 탭은 제외하고 현재 세션만 보여 준다.
  const activeSessions = sessions.filter((s) => !parkedTabs.includes(s));
  return (
    <div className="pro-groups">
      {gridAvailable && (
        <div className="pro-group-actions">
          <button
            type="button"
            className="ghost-btn small"
            data-testid="open-grid"
            onClick={() => store.setView("grid")}
          >
            <IconGrid size={17} aria-hidden="true" />
            {ko ? "그리드 보기" : "Open grid"}
          </button>
        </div>
      )}
      {activeSessions.length === 0 ? (
        <p className="pro-destination-empty" role="status">
          {ko
            ? "현재 활성 세션이 없습니다. 홈에서 새 연결을 시작하면 이 목록에 표시됩니다."
            : "There are no active sessions right now. Start a new connection from Home and it will appear here."}
        </p>
      ) : (
        <ul className="pro-group-list" aria-label={ko ? "활성 세션" : "Active sessions"}>
          {activeSessions.map((session) => (
            <li key={session.id}>
              <GroupSessionButton
                session={session}
                ko={ko}
                active={view === session.id}
                onSelect={() => store.setView(session.id)}
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function GroupSessionButton({ session, ko, active, onSelect }: {
  session: Session;
  ko: boolean;
  active: boolean;
  onSelect: () => void;
}) {
  const title = useSessionTitle(session);
  const terminal = session.kind === "terminal";
  const Icon = terminal ? IconTerminal : IconMonitor;
  const kindLabel = modeLabel(session.kind, ko);
  return (
    <button
      type="button"
      className={`pro-group-session${active ? " active" : ""}`}
      aria-current={active ? "page" : undefined}
      title={title}
      aria-label={`${title} · ${kindLabel}`}
      onClick={onSelect}
    >
      <span className="pro-group-icon"><Icon size={17} aria-hidden="true" /></span>
      <span className="pro-group-text">
        <span className="pro-group-title">{title}</span>
        <span className="pro-group-kind">{kindLabel}</span>
      </span>
    </button>
  );
}
