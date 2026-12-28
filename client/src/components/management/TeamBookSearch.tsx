import { useState } from "react";
import { countVisibleTeams } from "./shareMultiplicity.ts";
import { searchShares, type ShareFilters, type ShareRows } from "./teamBookSearch.ts";
import "./teamBookSearch.css";

const emptyFilters: ShareFilters = { query: "", team: "", site: "", soon: false };
const pageSize = 10;
const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function TeamBookSearch({ rows, asOf }: { rows: ShareRows; asOf: string }) {
  const [filters, setFilters] = useState(emptyFilters);
  const [limit, setLimit] = useState(pageSize);
  const { items, devices, expiring, teams, sites } = searchShares(rows, asOf, filters);
  const visibleTeamCount = countVisibleTeams(rows);
  const visible = items.slice(0, limit);
  const soon = new Set(searchShares(visible, asOf, { ...emptyFilters, soon: true }).items.map(row => row.grantId));

  function applyFilters(next: ShareFilters) {
    setFilters(next);
    setLimit(pageSize);
  }

  return <div className="rete-team-book-search">
    <p>조회 기준 <time dateTime={asOf}>{formatTime.format(new Date(asOf))} KST</time></p>
    <p>만료 예정은 서버 조회 시점부터 15분 이내에 만료되는 공유입니다.</p>
    <p>공유 범위는 같은 사업장·기기·세대에서 필터 적용 전에 열람 가능한 공유만 집계합니다.</p>
    <div className="rete-team-book-search-filters">
      <label>
        기기 ID 검색
        <input type="search" data-testid="team-book-search" value={filters.query}
          onChange={event => applyFilters({ ...filters, query: event.currentTarget.value })} />
      </label>
      <label>
        팀
        <select data-testid="team-book-filter-team" value={filters.team}
          onChange={event => applyFilters({ ...filters, team: event.currentTarget.value })}>
          <option value="">전체 팀</option>
          {teams.map(({ id, label }) => <option key={id} value={id}>{label} ({id})</option>)}
        </select>
      </label>
      <label>
        사업장 ID
        <select data-testid="team-book-filter-site" value={filters.site}
          onChange={event => applyFilters({ ...filters, site: event.currentTarget.value })}>
          <option value="">전체 사업장</option>
          {sites.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <label>
        공유 범위
        <select data-testid="team-book-coverage" value={filters.coverage ?? ""}
          onChange={event => {
            const value = event.currentTarget.value;
            applyFilters({ ...filters, coverage: value === "single" || value === "multiple" ? value : undefined });
          }}>
          <option value="">전체</option>
          <option value="single">한 팀</option>
          <option value="multiple">여러 팀</option>
        </select>
      </label>
    </div>
    <label className="rete-team-book-search-soon">
      <input type="checkbox" data-testid="team-book-soon" checked={filters.soon}
        onChange={event => applyFilters({ ...filters, soon: event.currentTarget.checked })} />
      15분 이내 만료 예정만
    </label>
    <button type="button" className="rm-assignment-button" data-testid="team-book-reset"
      onClick={() => applyFilters(emptyFilters)}>초기화</button>
    <p role="status" data-testid="team-book-summary">
      전체 공유 {rows.length}건 · 일치 공유 {items.length}건 · 고유 기기 {devices}대 · 만료 예정 {expiring}건
    </p>
    {rows.length === 0 && <p>공유된 기기가 없습니다.</p>}
    {rows.length > 0 && items.length === 0 && <p>조건에 일치하는 공유가 없습니다.</p>}
    {visible.length > 0 && <ul>
      {visible.map(row => <li key={row.grantId} data-testid="team-book-row">
        <strong><bdi>{row.teamLabel}</bdi> (<bdi>{row.teamId}</bdi>)</strong>
        <span>기기 <bdi>{row.id}</bdi> · 세대 {row.generation} · 사업장 <bdi>{row.siteId}</bdi></span>
        <span>조회 범위 내 {visibleTeamCount(row)}개 팀</span>
        <span>만료 <time dateTime={row.expiresAt}>{formatTime.format(new Date(row.expiresAt))} KST</time>
          {soon.has(row.grantId) && <strong> · 만료 예정</strong>}
        </span>
      </li>)}
    </ul>}
    {items.length > limit && <button type="button" className="rm-assignment-button" data-testid="team-book-more"
      onClick={() => setLimit(current => current + pageSize)}>더 보기</button>}
  </div>;
}
