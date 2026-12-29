import { useCallback, useId, useState } from "react";
import type {
  DeviceRecord, Inventory, InventoryError, InventoryResult, ManagementSession,
  MemberScopeItem, MemberScopePage, MemberScopeQuery, MemberScopeRole,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";
import { useImeForm } from "./useImeForm.ts";
import { MemberTeamFilter, MemberTeamMembership } from "./MemberTeamFilter.tsx";
import { MemberNameField } from "./MemberNameField.tsx";
import { MemberComparison } from "./MemberComparison.tsx";
import { matchesMemberName, validMemberName } from "./memberName.ts";
import "./onboarding.css";
import "./memberScopes.css";

const ROLE_LABELS: Record<MemberScopeRole, string> = { admin: "조직 관리자", viewer: "기기 조회자" };
const PRESENCE_LABELS = { empty: "열람 기기 없음", present: "열람 기기 있음" } as const;
const EMPTY_FILTERS: Filters = { role: null, siteId: null, member: null };
const PAGE_SIZE = 20;
const INLINE_SITE_LIMIT = 3;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

type Filters = Pick<MemberScopeQuery, "role" | "siteId" | "member" | "team" | "name" | "grant" | "unassigned" | "deviceCounts" | "devicePresence">;
type DeviceReaderTarget = { readonly device: string; readonly generation: number; readonly siteId: string };

interface MemberScopesProps {
  readonly inventory: Pick<Inventory, "listMemberScopes">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly deviceReaders?: { readonly target: DeviceReaderTarget; readonly onRefreshDetail: () => void };
}

export function deviceReaderTarget(id: string | null, detail: DeviceRecord, session: ManagementSession): DeviceReaderTarget | null {
  const { reportControl, site, enrollment } = detail;
  if (id === null || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || id !== detail.id || id !== reportControl?.id ||
      !Number.isSafeInteger(reportControl.generation) || reportControl.generation < 1 ||
      (enrollment !== undefined && enrollment?.generation !== reportControl.generation) ||
      !site.id.trim() || !session.scope.sites.some(option => option.id === site.id)) return null;
  return { device: id, generation: reportControl.generation, siteId: site.id };
}

export async function readMemberScopes(
  { inventory, session, onAccessError, deviceReaders }: MemberScopesProps,
  filters: Filters,
  cursors: readonly (string | null)[],
  signal: AbortSignal,
): Promise<InventoryResult<MemberScopePage>> {
  const { name, unassigned, deviceCounts, devicePresence } = filters;
  if (name !== undefined && !validMemberName(name)) return UNAVAILABLE;
  if (deviceCounts !== undefined && (deviceCounts !== true || deviceReaders || filters.grant !== undefined)) return UNAVAILABLE;
  if ((devicePresence !== undefined || Object.hasOwn(filters, "devicePresence")) &&
      ((devicePresence !== "empty" && devicePresence !== "present") ||
        deviceCounts !== true || deviceReaders || filters.grant !== undefined)) return UNAVAILABLE;
  if (unassigned !== undefined && (unassigned !== true || deviceReaders ||
      filters.role !== "viewer" || filters.siteId !== null || filters.grant !== undefined)) return UNAVAILABLE;
  const target = deviceReaders?.target;
  if (filters.grant !== undefined && (!target || filters.role !== "viewer" || filters.siteId !== target.siteId ||
      !filters.team || filters.team === "*" || filters.team === "~")) return UNAVAILABLE;
  const query = { ...filters, ...target, cursor: cursors.at(-1) ?? null };
  const result = await inventory.listMemberScopes?.(query, { scopeRevision: session.scopeRevision, signal });
  if (result && !result.ok) {
    // The shell checks session identity independently of this request's lifetime.
    if (result.error.status === 401 || result.error.status === 403) onAccessError(result.error);
    return result;
  }
  if (!result || signal.aborted) return UNAVAILABLE;

  const page = result.data;
  if (page.unassigned !== unassigned || page.deviceCounts !== deviceCounts) return UNAVAILABLE;
  if (page.devicePresence !== devicePresence ||
      Object.hasOwn(page, "devicePresence") !== (devicePresence !== undefined)) return UNAVAILABLE;
  if (page.grant !== filters.grant) return UNAVAILABLE;
  if (page.team !== filters.team || (page.teams !== undefined) !== (filters.team !== undefined)) {
    return UNAVAILABLE;
  }
  const teamIds = new Set(page.teams?.map(team => team.id));
  const allowed = new Set(session.scope.sites.map(site => site.id));
  const { counts } = page;
  const total = matchingCount(page);
  const remaining = total - (cursors.length - 1) * PAGE_SIZE;
  if (page.scopeRevision !== session.scopeRevision || page.role !== filters.role ||
      page.siteId !== query.siteId || page.member !== filters.member || page.name !== name ||
      page.device !== target?.device || page.generation !== target?.generation ||
      (page.siteId !== null && !allowed.has(page.siteId)) ||
      !Number.isSafeInteger(counts.admin) || counts.admin < 0 ||
      (unassigned && counts.admin !== 0) ||
      !Number.isSafeInteger(counts.viewer) || counts.viewer < 0 ||
      (unassigned && devicePresence === "present" && total !== 0) ||
      !Number.isSafeInteger(total) || (filters.member !== null && counts.admin + counts.viewer > 1) ||
      remaining < 0 || (cursors.length > 1 && remaining === 0) ||
      page.items.length !== Math.min(PAGE_SIZE, remaining)) return UNAVAILABLE;

  if (remaining > PAGE_SIZE) {
    if (!page.nextCursor?.trim() || page.nextCursor.length > 512 || cursors.includes(page.nextCursor)) return UNAVAILABLE;
  } else if (page.nextCursor !== null) {
    return UNAVAILABLE;
  }
  if (page.items.some((item, index) => {
    const expectedRole = filters.role ?? ((cursors.length - 1) * PAGE_SIZE + index < counts.admin ? "admin" : "viewer");
    const ids = item.teamIds;
    const team = filters.team;
    const wrongTeam = team === undefined ? ids !== undefined : ids === undefined ||
      ids.some(id => !teamIds.has(id)) ||
      (team === "~" ? ids.length !== 0 : team !== "*" && !ids.includes(team));
    const { deviceCount } = item;
    const wrongDeviceCount = deviceCounts === true
      ? typeof deviceCount !== "number" || !Number.isSafeInteger(deviceCount) || deviceCount < 0 ||
        (devicePresence === "empty" && deviceCount !== 0) ||
        (devicePresence === "present" && deviceCount === 0) ||
        (item.role === "viewer" && item.siteIds?.length === 0 && deviceCount !== 0)
      : deviceCount !== undefined;
    return wrongTeam || wrongDeviceCount || item.role !== expectedRole || (filters.member !== null && item.id !== filters.member) ||
      (name !== undefined && (typeof item.label !== "string" || !matchesMemberName(item.label, name))) ||
      (unassigned && (!Array.isArray(item.siteIds) || item.siteIds.length !== 0)) ||
      (item.role === "admin" ? item.siteIds !== null : item.siteIds === null ||
        (target ? item.siteIds.length !== 1 || item.siteIds[0] !== target.siteId
          : item.siteIds.some(id => !allowed.has(id)) ||
            (query.siteId !== null && !item.siteIds.includes(query.siteId))));
  })) return UNAVAILABLE;

  return result;
}

function matchingCount(page: MemberScopePage) {
  return page.role === null ? page.counts.admin + page.counts.viewer : page.counts[page.role];
}

export function MemberScopeRow({ item, principalId, sites, deviceScoped, teams }: {
  item: MemberScopeItem;
  principalId: string;
  sites: ReadonlyMap<string, string>;
  deviceScoped?: boolean;
  teams?: ReadonlyMap<string, string>;
}) {
  const siteList = item.siteIds && (
    <ul className="member-scopes-sites">
      {item.siteIds.map(id => <li key={id}>{sites.get(id)} (<bdi>{id}</bdi>)</li>)}
    </ul>
  );

  return (
    <li className="onboarding-row" data-testid="member-scopes-row">
      <div><strong><bdi>{item.label}</bdi></strong>{item.id === principalId && " · 본인"}</div>
      <div>내부 ID <bdi className="org-mono">{item.id}</bdi></div>
      <span className={`org-role org-role--${item.role}`}>{ROLE_LABELS[item.role]}</span>
      {deviceScoped && <span>{item.role === "admin" ? "근거 · 전체 사업장 열람" : "근거 · 해당 사업장 배정"}</span>}
      {item.siteIds === null ? <span>전체 사업장</span> : item.siteIds.length === 0 ? <span>사업장 미배정</span>
        : item.siteIds.length <= INLINE_SITE_LIMIT ? siteList
        : <details><summary>사업장 {item.siteIds.length}곳</summary>{siteList}</details>}
      {item.deviceCount !== undefined && <span data-testid="member-scopes-device-count">열람 기기 {item.deviceCount}대</span>}
      {teams && item.teamIds && <MemberTeamMembership ids={item.teamIds} teams={teams} />}
    </li>
  );
}

function MemberScopesList({ inventory, session, onAccessError, deviceReaders }: MemberScopesProps) {
  const imeForm = useImeForm();
  const [draft, setDraft] = useState<Filters>(EMPTY_FILTERS);
  const [editing, setEditing] = useState(false);
  const [invalidName, setInvalidName] = useState(false);
  const [{ filters, cursors, version }, setRequest] = useState({
    filters: EMPTY_FILTERS,
    cursors: [null] as readonly (string | null)[],
    version: 0,
  });
  const read = useCallback((signal: AbortSignal) =>
    readMemberScopes({ inventory, session, onAccessError, deviceReaders }, filters, cursors, signal),
  [inventory, session, onAccessError, deviceReaders, filters, cursors]);
  const state = useLoad(String(version), read, editing);
  const page = !editing && state.kind === "ready" && !state.refreshing ? state.data : null;
  const failure = !editing && state.kind === "error" ? state.error : null;
  const expired = failure?.status === 400 && failure.code === "cursor-expired";
  const target = deviceReaders?.target;
  const sites = new Map(session.scope.sites.map(({ id, label }) => [id, label]));
  const teamMode = filters.team !== undefined;
  const teams = teamMode && state.kind === "ready" && (editing || !state.refreshing) ? state.data.teams : undefined;
  const teamLabels = teams && new Map(teams.map(({ id, label }) => [id, label]));

  function edit(changes: Partial<Filters>) {
    setDraft(current => ({ ...current, ...changes }));
    setEditing(true);
  }

  function toggleUnassigned(checked: boolean) {
    setDraft(({ unassigned: _unassigned, ...current }) => checked
      ? { ...current, unassigned: true, role: "viewer", siteId: null }
      : { ...current, role: null });
    setEditing(true);
  }

  function toggleDeviceCounts(checked: boolean) {
    setDraft(({ deviceCounts: _deviceCounts, devicePresence: _devicePresence, ...current }) =>
      checked ? { ...current, deviceCounts: true } : current);
    setEditing(true);
  }

  function editDevicePresence(value: string) {
    setDraft(({ devicePresence: _devicePresence, ...current }) =>
      value === "empty" || value === "present" ? { ...current, devicePresence: value } : current);
    setEditing(true);
  }

  function apply(next: Filters) {
    setDraft(next);
    setEditing(false);
    setInvalidName(false);
    setRequest(current => ({ filters: next, cursors: [null], version: current.version + 1 }));
  }

  function submit() {
    const { name, ...otherFilters } = draft;
    const trimmed = name?.trim() ?? "";
    if (trimmed && !validMemberName(trimmed)) {
      setInvalidName(true);
      return;
    }
    apply(trimmed ? { ...otherFilters, name: trimmed } : otherFilters);
  }

  function navigate(back: boolean) {
    if (!page || (back ? cursors.length === 1 : page.nextCursor === null)) return;
    setRequest({ filters, cursors: back ? cursors.slice(0, -1) : [...cursors, page.nextCursor], version: version + 1 });
  }

  function toggleTeams() {
    const { team, ...otherFilters } = filters;
    apply(team === undefined ? { ...otherFilters, team: "*" } : otherFilters);
  }

  return (
    <div className="onboarding-list member-scopes-list">
      {target ? <>
        <div className="member-scopes-target">
          <p>기기 ID <bdi className="org-mono">{target.device}</bdi> · 세대 {target.generation}</p>
          <p>사업장 {sites.get(target.siteId)} (<bdi>{target.siteId}</bdi>)</p>
        </div>
        <p>현재 서버 설정 기준입니다. 로그인 상태, IdP 계정 활성 상태, 원격 접속 및 제어 권한은 이 목록에서 확인할 수 없습니다.</p>
      </> : <p>현재 서버 설정에서 구성원이 기기를 조회할 수 있는 사업장을 확인합니다.</p>}
      <div className="member-scopes-team-controls">
        <label>
          <input type="checkbox" data-testid="member-teams-toggle" checked={teamMode} onChange={toggleTeams} />
          사용자 팀 표시
        </label>
        <p>팀 표시를 바꾸면 적용하지 않은 조건을 초기화합니다.</p>
        {teamMode && <p>사용자 팀은 구성원 분류입니다. 팀에 사업장 조회 범위를 부여할 수 없으며 기기 그룹과 별개입니다.</p>}
      </div>
      <form className="onboarding-filters" {...imeForm} onSubmit={event => { event.preventDefault(); submit(); }}>
        <label>
          내부 ID (완전 일치)
          <input type="search" data-testid="member-scopes-id" value={draft.member ?? ""}
            maxLength={64} pattern={"[A-Za-z0-9_\\-]{1,64}"}
            onChange={event => edit({ member: event.currentTarget.value || null })} />
        </label>
        <MemberNameField value={draft.name ?? ""} onChange={name => {
          setInvalidName(false);
          edit({ name });
        }} />
        {invalidName && <p role="alert">표시 이름은 80자 이내로 입력하고 제어 문자나 잘못된 문자를 제거해 주세요.</p>}
        <label>
          역할
          <select data-testid="member-scopes-role" value={draft.role ?? ""} disabled={draft.unassigned} onChange={event => {
            const value = event.currentTarget.value;
            edit({ role: value === "admin" || value === "viewer" ? value : null });
          }}>
            <option value="">전체 역할</option>
            <option value="admin">{ROLE_LABELS.admin}</option>
            <option value="viewer">{ROLE_LABELS.viewer}</option>
          </select>
        </label>
        {!target && <label>
          사업장
          <select data-testid="member-scopes-site" value={draft.siteId ?? ""} disabled={draft.unassigned}
            onChange={event => edit({ siteId: event.currentTarget.value || null })}>
            <option value="">전체 사업장</option>
            {Array.from(sites, ([id, label]) => <option key={id} value={id}>{label} ({id})</option>)}
          </select>
        </label>}
        {!deviceReaders && <div className="member-scopes-team-controls">
          <label>
            <input type="checkbox" data-testid="member-scopes-unassigned" checked={draft.unassigned === true}
              onChange={event => toggleUnassigned(event.currentTarget.checked)} />
            사업장 미배정 조회자만
          </label>
          <label>
            <input type="checkbox" data-testid="member-scopes-device-counts" checked={draft.deviceCounts === true}
              onChange={event => toggleDeviceCounts(event.currentTarget.checked)} />
            열람 기기 수 포함
          </label>
          {draft.deviceCounts && <label>
            열람 기기 유무
            <select data-testid="member-scopes-presence" value={draft.devicePresence ?? ""}
              onChange={event => editDevicePresence(event.currentTarget.value)}>
              <option value="">전체</option>
              <option value="empty">{PRESENCE_LABELS.empty}</option>
              <option value="present">{PRESENCE_LABELS.present}</option>
            </select>
          </label>}
        </div>}
        {teams && <MemberTeamFilter teams={teams} value={draft.team ?? "*"} onChange={team => edit({ team })} />}
        <div className="onboarding-actions">
          <button className="org-button" type="submit" data-testid="member-scopes-apply">적용</button>
          <button className="org-button" type="button" data-testid="member-scopes-reset"
            onClick={() => apply(teamMode ? { ...EMPTY_FILTERS, team: "*" } : EMPTY_FILTERS)}>초기화</button>
        </div>
      </form>

      {deviceReaders && failure?.status === 404 ? (
        <div role="alert">
          <p>현재 기기 결속을 확인할 수 없습니다. 기기 상세를 새로고침해 주세요.</p>
          <button className="org-button" type="button" onClick={deviceReaders.onRefreshDetail}>기기 상세 새로고침</button>
        </div>
      ) : failure ? (
        <div role="alert">
          <p>{expired ? "페이지가 만료되었습니다." : "구성원 조회 범위를 불러오지 못했습니다."}</p>
          <button className="org-button" type="button" onClick={() => {
            if (expired) apply(filters);
            else setRequest(current => ({ ...current, version: current.version + 1 }));
          }}>
            {expired ? "첫 페이지로 돌아가기" : "다시 시도"}
          </button>
        </div>
      ) : (
        <div role="status">
          {editing ? <p>변경한 조건을 적용해 주세요.</p> : page ? <>
            {page.unassigned && <p>적용 조건 · 사업장 미배정 조회자만</p>}
            {page.devicePresence && <p>적용 조건 · {PRESENCE_LABELS[page.devicePresence]}</p>}
            {page.deviceCounts && <p>집계 범위 · {page.siteId === null ? "각 구성원의 전체 배정 범위" : sites.get(page.siteId)}
              {page.siteId !== null && <> (<bdi>{page.siteId}</bdi>)</>} · 조회 시점의 등록 기기 수이며 접속 권한과 별개입니다.</p>}
            {page.deviceCounts && <p>사업장이 배정되어 있어도 집계 범위에 등록 기기가 없으면 0대로 표시됩니다.</p>}
            <p>{page.name !== undefined ? (teamMode ? "팀·사업장·내부 ID·표시 이름 조건 기준" : "사업장·내부 ID·표시 이름 조건 기준")
              : teamMode ? "팀·사업장·내부 ID 조건 기준" : "사업장과 내부 ID 조건 기준"} · 관리자 {page.counts.admin}명 · 조회자 {page.counts.viewer}명</p>
            <p>{page.role === null ? "전체 역할" : ROLE_LABELS[page.role]} {matchingCount(page)}명{matchingCount(page) === 0
              ? " · 조건에 맞는 구성원이 없습니다."
              : ` · ${cursors.length}페이지`}</p>
          </> : <p>구성원 조회 범위를 불러오는 중입니다.</p>}
        </div>
      )}

      {page && !target && page.items.length >= 2 && (
        <MemberComparison key={version} items={page.items} sites={sites} />
      )}
      {page && page.items.length > 0 && (
        <ul className="onboarding-rows">
          {page.items.map(item => <MemberScopeRow key={item.id} item={item} principalId={session.principal.id}
            sites={sites} deviceScoped={!!target} teams={teamLabels} />)}
        </ul>
      )}
      <nav className="onboarding-actions" aria-label="구성원 조회 범위 페이지">
        <button className="org-button" type="button" data-testid="member-scopes-prev" onClick={() => navigate(true)}
          aria-disabled={!page || cursors.length === 1}>이전</button>
        <button className="org-button" type="button" data-testid="member-scopes-next" onClick={() => navigate(false)}
          aria-disabled={!page?.nextCursor}>다음</button>
      </nav>
    </div>
  );
}

export function MemberScopes(props: MemberScopesProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const { inventory, session, deviceReaders } = props;
  if (session.principal.role !== "admin" || !session.permissions.organization || !inventory.listMemberScopes) return null;
  const title = deviceReaders ? "이 기기의 조직 열람 범위" : "구성원 사업장 조회 범위";
  const target = deviceReaders?.target;
  const targetKey = target ? JSON.stringify([target.device, target.generation, target.siteId]) : "organization";

  return (
    <section className="org-card onboarding-queue member-scopes" aria-label={title}>
      <button className="org-button" type="button" data-testid={deviceReaders ? "device-readers-toggle" : "member-scopes-toggle"} aria-expanded={open}
        aria-controls={id} onClick={() => setOpen(value => !value)}>
        {title}
      </button>
      <div id={id} hidden={!open}>
        {open && <MemberScopesList key={targetKey} {...props} />}
      </div>
    </section>
  );
}
