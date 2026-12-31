// Sessions page: there is no server-backed room provider yet, so the rooms
// section only states that; ordinary open tabs are listed separately.
import { useId } from "react";
import { activeSessionTabs } from "../lib/room-surface.ts";
import { showGrid, store, useSessionTitle, useStore, type Session } from "../lib/store";
import { IconGrid, IconMonitor, IconTerminal } from "./Icons";
import "./GroupSessions.css";

function modeLabel(mode: string, ko: boolean): string {
  return mode === "terminal"
    ? (ko ? "원격 CLI" : "Remote CLI")
    : (ko ? "원격 데스크탑" : "Remote desktop");
}

export function GroupRooms({ ko }: { ko: boolean }) {
  const id = useId();
  return (
    <section className="group-rooms" data-testid="group-rooms" aria-labelledby={`${id}-rooms`}>
      <h2 id={`${id}-rooms`}>{ko ? "협업 룸" : "Collaboration rooms"}</h2>
      <p className="group-room-status" role="status" data-testid="group-rooms-unavailable">
        {ko
          ? "이 서버에는 협업 룸 서비스가 연결되어 있지 않아 방 생성과 게스트 초대를 사용할 수 없습니다."
          : "The collaboration room service is not connected on this server, so room creation and guest invitations are unavailable."}
      </p>
    </section>
  );
}

export function GroupTabs({ ko }: { ko: boolean }) {
  const sessions = useStore((s) => s.sessions);
  const parkedTabs = useStore((s) => s.parkedTabs);
  const view = useStore((s) => s.view);
  const gridAvailable = useStore(showGrid);
  const tabs = activeSessionTabs(sessions, parkedTabs);
  return (
    <section className="group-tabs" data-testid="group-tabs" aria-labelledby="group-tabs-title">
      <div className="group-tabs-head">
        <div className="group-tabs-heading">
          <h2 id="group-tabs-title">{ko ? "활성 탭" : "Active tabs"}</h2>
          <p className="group-room-note">
            {ko ? "이 기기에 열려 있는 세션입니다." : "Sessions open on this device."}
          </p>
        </div>
        {gridAvailable && (
          <button
            type="button"
            className="ghost-btn small"
            data-testid="open-grid"
            onClick={() => store.setView("grid")}
          >
            <IconGrid size={17} aria-hidden="true" />
            {ko ? "그리드 보기" : "Open grid"}
          </button>
        )}
      </div>
      {tabs.length === 0 ? (
        <p className="pro-destination-empty" role="status">
          {ko
            ? "열려 있는 활성 탭이 없습니다. 홈에서 새 세션을 시작하면 이 목록에 표시됩니다."
            : "There are no active tabs right now. Start a new session from Home and it will appear here."}
        </p>
      ) : (
        <ul className="pro-group-list" aria-label={ko ? "활성 탭" : "Active tabs"}>
          {tabs.map((session) => (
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
    </section>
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
