import { createContext, useContext, useId, useState, type ReactNode } from "react";
import {
  validTeamAlias, type TeamCommand, type TeamRow, type TeamSnapshot, type TeamTransport,
} from "../../../../management/organizationTeam/model.ts";
import type { ManagementSession } from "../contracts.ts";
import { RoleControls } from "../roleWithdrawal/RoleControls.tsx";
import { useTeamSnapshot } from "./useTeamSnapshot.ts";
import "./teams.css";

const TransportContext = createContext<TeamTransport | null>(null);

export function TeamProvider({ transport, children }: { transport: TeamTransport; children: ReactNode }) {
  return <TransportContext.Provider value={transport}>{children}</TransportContext.Provider>;
}

export function useTeamPanelEnabled(): boolean {
  return useContext(TransportContext) !== null;
}

const labels = {
  en: {
    title: "Team directory", search: "Search members", filter: "Team", all: "All teams",
    unassigned: "Unassigned", assign: "Change team", alias: "Alias", edit: "Edit alias",
    confirm: "Confirm", cancel: "Cancel", reload: "Reload", empty: "No matching members.",
    loading: "Loading teams…", ready: "", saving: "Saving…", saved: "Changes saved.",
    expired: "Team directory expired. Reload to continue.", conflict: "Team directory changed. Reload to continue.",
    login: "Session expired. Sign in again.", denied: "Access to the team directory was denied.",
    unavailable: "Team directory unavailable.", clearAlias: "Clear alias",
  },
  ko: {
    title: "팀 구성원", search: "구성원 검색", filter: "팀", all: "모든 팀",
    unassigned: "미배정", assign: "팀 변경", alias: "별칭", edit: "별칭 편집",
    confirm: "확인", cancel: "취소", reload: "다시 불러오기", empty: "조건에 맞는 구성원이 없습니다.",
    loading: "팀 정보를 불러오는 중입니다.", ready: "", saving: "저장 중입니다.", saved: "변경 사항을 저장했습니다.",
    expired: "팀 정보가 만료되었습니다. 다시 불러오세요.", conflict: "팀 정보가 변경되었습니다. 다시 불러오세요.",
    login: "세션이 만료되었습니다. 다시 로그인하세요.", denied: "팀 정보를 볼 권한이 없습니다.",
    unavailable: "팀 정보를 불러올 수 없습니다.", clearAlias: "별칭 삭제",
  },
} as const;

type Language = keyof typeof labels;
type Copy = typeof labels[keyof typeof labels];
type Change = { action: "assign"; teamId: string | null } | { action: "edit"; alias: string | null };

function identity({ id, label }: { id: string; label: string }) {
  return `${label} (${id})`;
}

function teamName(snapshot: TeamSnapshot, id: string | null, copy: Copy) {
  const team = snapshot.teams.find(candidate => candidate.id === id);
  return team ? identity(team) : copy.unassigned;
}

function MemberRow({ row, snapshot, session, language, copy, busy, confirming, propose }: {
  session: ManagementSession; language: Language; row: TeamRow; snapshot: TeamSnapshot; copy: Copy; busy: boolean; confirming: boolean;
  propose: (memberId: string, change: Change) => void;
}) {
  const [teamId, setTeamId] = useState(row.teamId ?? "");
  const [alias, setAlias] = useState(row.alias ?? "");
  const member = identity(row);
  return <li className="org-teams__row" data-testid={`team-row-${row.id}`}>
    <div className="org-teams__identity">
      <strong>{member}</strong>
      {row.alias !== null && <span>{row.alias}</span>}
      <span>{teamName(snapshot, row.teamId, copy)}</span>
    </div>
    {(snapshot.canAssign || snapshot.canEdit) && <div className="org-teams__controls">
      {snapshot.canAssign && <div className="org-teams__actions">
        <label className="org-teams__field">
          {copy.filter}
          <select data-testid={`team-choice-${row.id}`} aria-label={`${copy.filter} · ${member}`} disabled={busy || confirming} value={teamId}
            onChange={event => setTeamId(event.target.value)}>
            <option value="">{copy.unassigned}</option>
            {snapshot.teams.filter(team => row.eligibleTeamIds.includes(team.id)).map(team =>
              <option key={team.id} value={team.id}>{identity(team)}</option>)}
          </select>
        </label>
        <button type="button" className="org-button" data-testid={`team-assign-${row.id}`} aria-label={`${copy.assign} · ${member}`}
          disabled={busy || confirming || (teamId || null) === row.teamId}
          onClick={() => propose(row.id, { action: "assign", teamId: teamId || null })}>{copy.assign}</button>
      </div>}
      {snapshot.canEdit && <div className="org-teams__actions">
        <label className="org-teams__field">
          {copy.alias}
          <input data-testid={`team-alias-${row.id}`} aria-label={`${copy.alias} · ${member}`} disabled={busy || confirming} value={alias}
            onChange={event => setAlias(event.target.value)} />
        </label>
        <button type="button" className="org-button" data-testid={`team-edit-${row.id}`} aria-label={`${copy.edit} · ${member}`}
          disabled={busy || confirming || (alias || null) === row.alias || (alias !== "" && !validTeamAlias(alias))}
          onClick={() => propose(row.id, { action: "edit", alias: alias || null })}>{copy.edit}</button>
      </div>}
    </div>}
    <RoleControls snapshot={snapshot} session={session} memberId={row.id} member={member} language={language} />
  </li>;
}

function Directory({ snapshot, session, language, copy, busy, save }: {
  session: ManagementSession; language: Language; snapshot: TeamSnapshot; copy: Copy; busy: boolean; save: (command: TeamCommand) => void;
}) {
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("");
  const [pending, setPending] = useState<TeamCommand | null>(null);
  const [reset, setReset] = useState(0);
  const query = search.trim().toLowerCase();
  const rows = snapshot.rows.filter(row => (!filter || row.teamId === filter) &&
    [row.label, row.alias ?? "", row.id].some(value => value.toLowerCase().includes(query)));
  const target = pending && snapshot.rows.find(row => row.id === pending.memberId);

  function propose(memberId: string, change: Change) {
    if (pending || busy) return;
    const { organizationId, principalId, scopeRevision, version } = snapshot;
    setPending({ organizationId, principalId, scopeRevision, version, memberId, ...change });
  }

  const description = useId();
  return <>
    <div className="org-teams__filters">
      <label className="org-teams__field">
        {copy.search}
        <input type="search" data-testid="team-search" value={search} disabled={busy || pending !== null}
          onChange={event => setSearch(event.target.value)} />
      </label>
      <label className="org-teams__field">
        {copy.filter}
        <select data-testid="team-filter" value={filter} disabled={busy || pending !== null}
          onChange={event => setFilter(event.target.value)}>
          <option value="">{copy.all}</option>
          {snapshot.teams.map(team => <option key={team.id} value={team.id}>{identity(team)}</option>)}
        </select>
      </label>
    </div>
    {rows.length ? <ul className="org-teams__rows">
      {rows.map(row => <MemberRow key={`${snapshot.version}:${row.id}:${reset}`} row={row} snapshot={snapshot} session={session} language={language} copy={copy}
        busy={busy} confirming={pending !== null} propose={propose} />)}
    </ul> : <p className="org-teams__empty">{copy.empty}</p>}
    {pending && target && <div className="org-teams__confirm">
      <p id={description}>{identity(target)} · {pending.action === "assign"
        ? `${copy.assign} · ${teamName(snapshot, pending.teamId, copy)}`
        : pending.alias === null ? copy.clearAlias : `${copy.edit} · ${pending.alias}`}</p>
      <div className="org-teams__actions">
        <button type="button" className="org-button" data-testid="team-confirm" aria-describedby={description} autoFocus onClick={() => {
          setPending(null);
          save(pending);
        }}>{copy.confirm}</button>
        <button type="button" className="org-button" data-testid="team-cancel" onClick={() => {
          setPending(null);
          setReset(value => value + 1);
        }}>{copy.cancel}</button>
      </div>
    </div>}
  </>;
}

function ConnectedPanel({ transport, session }: { transport: TeamTransport; session: ManagementSession }) {
  const { snapshot, status, reload, save } = useTeamSnapshot(transport, session);
  const heading = useId();
  const language = typeof document !== "undefined" &&
    /^ko(?:-|$)/i.test(document.documentElement.lang) ? "ko" : "en";
  const copy = labels[language];
  const busy = status === "loading" || status === "saving";
  return <section className="org-teams" data-testid="team-panel" lang={language} aria-labelledby={heading}>
    <header className="org-teams__header">
      <h2 id={heading}>{copy.title}</h2>
      {status !== "login" && status !== "denied" && <button type="button" className="org-button"
        data-testid="team-reload" onClick={reload} disabled={busy}>{copy.reload}</button>}
    </header>
    <p className="org-teams__status" data-testid="team-status" data-state={status}
      role="status" aria-live="polite">{copy[status]}</p>
    {snapshot && <Directory snapshot={snapshot} session={session} language={language} copy={copy} busy={busy} save={save} />}
  </section>;
}

export function TeamPanel({ session }: { session: ManagementSession }) {
  const transport = useContext(TransportContext);
  if (!transport || !session.permissions.organization) return null;
  const key = JSON.stringify([session.organization.id, session.principal.id, session.principal.role,
    session.scopeRevision, session.syncedAt]);
  return <ConnectedPanel key={key} transport={transport} session={session} />;
}
