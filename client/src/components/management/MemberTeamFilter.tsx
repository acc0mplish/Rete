export type MemberTeam = { readonly id: string; readonly label: string };

export function MemberTeamFilter({ teams, value, onChange }: {
  teams: readonly MemberTeam[];
  value: string;
  onChange: (team: string) => void;
}) {
  return (
    <label>
      사용자 팀
      <select data-testid="member-teams-filter" value={value} onChange={event => onChange(event.currentTarget.value)}>
        <option value="*">전체 팀</option>
        <option value="~">팀 미소속</option>
        {teams.map(({ id, label }) => <option key={id} value={id}>{label} ({id})</option>)}
      </select>
    </label>
  );
}

export function MemberTeamMembership({ ids, teams }: {
  ids: readonly string[];
  teams: ReadonlyMap<string, string>;
}) {
  return (
    <div data-testid="member-teams-row">
      {ids.length === 0 ? "팀 미소속" : <>
        사용자 팀
        <ul className="member-scopes-sites">
          {ids.map(id => <li key={id}><bdi>{teams.get(id)}</bdi> (<bdi>{id}</bdi>)</li>)}
        </ul>
      </>}
    </div>
  );
}
