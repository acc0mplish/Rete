import { useCallback, useId, useState } from "react";
import type { ReactNode } from "react";
import type {
  Inventory, InventoryError, InventoryResult, ManagementSession, TeamBookAuditPage, TeamBookAuditQuery,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";
import { AuditTime, GrantAuditPair } from "./GrantAuditPair.tsx";
import { auditGenerationLabel } from "./auditGenerationLabel.ts";
import { readRecovery } from "./readRecovery.ts";
import { useImeForm } from "./useImeForm.ts";
import "./onboarding.css";
import "./teamBookAudit.css";

type Filters = Omit<TeamBookAuditQuery, "cursor" | "grant">;
type Draft = Omit<Filters, "generation" | "site"> & { generationText: string; site: string };
type AuditItem = TeamBookAuditPage["items"][number];
const EMPTY_FILTERS: Filters = { device: null, team: null, action: null };
const PAGE_SIZE = 20;
const ID_PATTERN = "[A-Za-z0-9_\\-]{1,64}";
const DEVICE_PATTERN = new RegExp(`^${ID_PATTERN}$`);
const GENERATION_PATTERN = /^[1-9][0-9]*$/;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const ACTIONS = { share: "공유", revoke: "회수" } as const;

interface Props {
  readonly inventory: Pick<Inventory, "listTeamBookAudit">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly fixedDevice?: { readonly id: string; readonly generation: number };
}

export async function readTeamBookAudit(
  { inventory, session, onAccessError, fixedDevice }: Props,
  filters: Filters,
  cursors: readonly (string | null)[],
  signal: AbortSignal,
): Promise<InventoryResult<TeamBookAuditPage>> {
  if (Object.hasOwn(filters, "grant")) return UNAVAILABLE;
  const device = fixedDevice?.id ?? filters.device;
  const generation = filters.generation;
  const hasGeneration = Object.hasOwn(filters, "generation");
  const site = filters.site;
  const hasSite = Object.hasOwn(filters, "site");
  const sites = new Set(session.scope.sites.map(site => site.id));
  if (device !== null && (typeof device !== "string" || !DEVICE_PATTERN.test(device))) return UNAVAILABLE;
  if (hasGeneration && (device === null ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1)) {
    return UNAVAILABLE;
  }
  if (hasSite && (typeof site !== "string" || site.trim() === "" || !sites.has(site))) return UNAVAILABLE;
  const result = await inventory.listTeamBookAudit?.(
    { ...filters, device, cursor: cursors.at(-1) ?? null }, { scopeRevision: session.scopeRevision, signal },
  );
  if (result && !result.ok) {
    // The shell owns session identity. Closing the panel only retires its results.
    if (result.error.status === 401 || result.error.status === 403) onAccessError(result.error);
    return result;
  }
  if (!result || signal.aborted) return UNAVAILABLE;

  const page = result.data;
  if (Object.hasOwn(page, "grant")) return UNAVAILABLE;
  const remaining = page.total - (cursors.length - 1) * PAGE_SIZE;
  if (page.scopeRevision !== session.scopeRevision || page.device !== device ||
      page.team !== filters.team || page.action !== filters.action ||
      Object.hasOwn(page, "generation") !== hasGeneration ||
      (hasGeneration && page.generation !== generation) ||
      Object.hasOwn(page, "site") !== hasSite ||
      (hasSite && page.site !== site) ||
      !Number.isSafeInteger(page.total) || remaining < 0 || (remaining === 0 && cursors.length > 1) ||
      page.items.length !== Math.min(remaining, PAGE_SIZE)) return UNAVAILABLE;

  const next = page.nextCursor;
  if (remaining > PAGE_SIZE
    ? !next || next.length > 512 || !CURSOR_PATTERN.test(next) || cursors.includes(next)
    : next !== null) return UNAVAILABLE;

  if (page.items.some(item => !sites.has(item.siteId) ||
      (hasSite && item.siteId !== site) ||
      (device !== null && item.id !== device) ||
      (hasGeneration && item.generation !== generation) ||
      (filters.team !== null && item.teamId !== filters.team) ||
      (filters.action !== null && item.action !== filters.action))) return UNAVAILABLE;

  return result;
}

export function TeamBookAuditRow({ item, currentGeneration, children }: {
  readonly item: AuditItem;
  readonly currentGeneration?: number;
  readonly children?: ReactNode;
}) {
  return <li className="onboarding-row" data-testid="team-audit-row">
    <strong>{ACTIONS[item.action]}</strong>
    <span>기록 시각 <AuditTime value={item.recordedAt} /></span>
    <span>당시 기기 ID <bdi className="org-mono">{item.id}</bdi> · 세대 {item.generation}
      {currentGeneration !== undefined && ` · ${auditGenerationLabel(item.generation, currentGeneration)}`}</span>
    <span>당시 팀 ID <bdi className="org-mono">{item.teamId}</bdi></span>
    <span>당시 사업장 ID <bdi className="org-mono">{item.siteId}</bdi></span>
    <span>공유 ID <bdi className="org-mono">{item.grantId}</bdi></span>
    <span>기록 주체 {item.actor === "self" ? "본인" : "다른 관리자"}</span>
    <span>공유 당시 예정 만료 <AuditTime value={item.expiresAt} /></span>
    {children}
  </li>;
}

function AuditList({ inventory, session, onAccessError, fixedDevice }: Props) {
  const imeForm = useImeForm();
  const [draft, setDraft] = useState<Draft>({ ...EMPTY_FILTERS, generationText: "", site: "" });
  const generationErrorId = useId();
  const [editing, setEditing] = useState(false);
  const [selectedPair, setSelectedPair] = useState<AuditItem | null>(null);
  const [{ filters, cursors, version }, setRequest] = useState({
    filters: EMPTY_FILTERS, cursors: [null] as readonly (string | null)[], version: 0,
  });
  const run = useCallback((signal: AbortSignal) =>
    readTeamBookAudit({ inventory, session, onAccessError, fixedDevice }, filters, cursors, signal),
  [inventory, session, onAccessError, fixedDevice, filters, cursors]);
  const state = useLoad(String(version), run, editing);
  const page = !editing && state.kind === "ready" && !state.refreshing ? state.data : null;
  const error = !editing && state.kind === "error" ? state.error : null;
  const expired = error?.status === 400 && error.code === "cursor-expired";
  const generation = draft.generationText === "" ? undefined : Number(draft.generationText);
  let generationError: string | null = null;
  if (generation !== undefined) {
    if (!GENERATION_PATTERN.test(draft.generationText) || !Number.isSafeInteger(generation)) {
      generationError = "등록 세대는 앞에 0이 없는 양의 정수(최대 9007199254740991)로 입력해 주세요.";
    } else if (!(fixedDevice?.id ?? draft.device)) {
      generationError = "등록 세대를 지정하려면 기기 ID를 입력해 주세요.";
    }
  }

  function edit(changes: Partial<Draft>) {
    setSelectedPair(null);
    setDraft(current => ({ ...current, ...changes }));
    setEditing(true);
  }

  function apply(next: Filters) {
    setSelectedPair(null);
    const { device, team, action, generation, site } = next;
    setDraft({ device, team, action, generationText: generation === undefined ? "" : String(generation), site: site ?? "" });
    setEditing(false);
    setRequest(current => ({ filters: next, cursors: [null], version: current.version + 1 }));
  }

  function navigate(back: boolean) {
    if (!page || (back ? cursors.length === 1 : page.nextCursor === null)) return;
    setSelectedPair(null);
    setRequest({ filters, cursors: back ? cursors.slice(0, -1) : [...cursors, page.nextCursor], version: version + 1 });
  }

  return <div className="onboarding-list team-audit-list">
    <p>명시적으로 공유하거나 회수한 기록입니다. 만료, 서버 재시작, 배정 변경은 회수로 기록하지 않습니다.
      사업장은 공유 당시 기준입니다. 현재 사업장, 주소록, 실제 접근 권한은 이 기록에서 확인할 수 없습니다.</p>
    {fixedDevice && <p>기기 ID <bdi className="org-mono">{fixedDevice.id}</bdi> · 현재 세대 {fixedDevice.generation}.
      {!editing && (filters.generation === undefined ? " 다른 세대의 기록도 표시합니다."
        : ` 세대 ${filters.generation}의 기록만 표시합니다.`)}
      {" "}공유·회수 직후에는 이력이 자동 갱신되지 않습니다.</p>}
    <form className="onboarding-filters" {...imeForm} onSubmit={event => {
      event.preventDefault();
      if (generationError) return;
      const { device, team, action, site } = draft;
      apply({
        device, team, action,
        ...(generation === undefined ? {} : { generation }),
        ...(site === "" ? {} : { site }),
      });
    }}>
      {!fixedDevice && <label>기기 ID (완전 일치)
        <input type="search" data-testid="team-audit-device" value={draft.device ?? ""}
          maxLength={64} pattern={ID_PATTERN} onChange={event => edit({ device: event.currentTarget.value || null })} />
      </label>}
      <label>등록 세대 (빈칸은 전체)
        <input type="text" inputMode="numeric" data-testid="team-audit-generation"
          value={draft.generationText} aria-invalid={generationError !== null}
          aria-describedby={generationError ? generationErrorId : undefined}
          onChange={event => edit({ generationText: event.currentTarget.value })} />
      </label>
      {generationError && <p id={generationErrorId} role="alert">{generationError}</p>}
      <label>팀 ID (완전 일치)
        <input type="search" data-testid="team-audit-team" value={draft.team ?? ""}
          maxLength={64} pattern={ID_PATTERN} onChange={event => edit({ team: event.currentTarget.value || null })} />
      </label>
      <label>작업
        <select data-testid="team-audit-action" value={draft.action ?? ""} onChange={event => {
          const value = event.currentTarget.value;
          edit({ action: value === "share" || value === "revoke" ? value : null });
        }}>
          <option value="">전체 작업</option>
          <option value="share">{ACTIONS.share}</option>
          <option value="revoke">{ACTIONS.revoke}</option>
        </select>
      </label>
      <label>공유 당시 사업장
        <select data-testid="team-audit-site" value={draft.site}
          onChange={event => edit({ site: event.currentTarget.value })}>
          <option value="">전체 사업장</option>
          {session.scope.sites.map(({ id, label }) => <option key={id} value={id}>{label} ({id})</option>)}
        </select>
      </label>
      <div className="onboarding-actions">
        <button className="org-button" type="submit" data-testid="team-audit-apply"
          disabled={generationError !== null}>적용</button>
        {fixedDevice && <button className="org-button" type="button" data-testid="team-audit-current"
          onClick={() => edit({ generationText: String(fixedDevice.generation) })}>현재 세대만</button>}
        <button className="org-button" type="button" data-testid="team-audit-reset"
          onClick={() => apply(EMPTY_FILTERS)}>초기화</button>
        {fixedDevice && <button className="org-button" type="button" data-testid="team-audit-refresh"
          disabled={editing} onClick={() => apply(filters)}>이력 새로고침</button>}
      </div>
    </form>
    {error ? <div role="alert">
      <p>{expired ? "페이지가 만료되었습니다." : "팀 주소록 공유 이력을 불러오지 못했습니다."}</p>
      <p>{readRecovery(error.code, expired)}</p>
      {expired ? <button className="org-button" type="button" data-testid="team-audit-first"
        onClick={() => apply(filters)}>첫 페이지로 돌아가기</button>
        : <button className="org-button" type="button" onClick={() =>
          setRequest(current => ({ ...current, version: current.version + 1 }))}>다시 시도</button>}
    </div> : <p role="status">{editing ? "변경한 조건을 적용해 주세요."
      : !page ? "팀 주소록 공유 이력을 불러오는 중입니다."
      : page.total === 0 ? "조건에 맞는 기록이 없습니다."
      : `전체 ${page.total}건 · ${cursors.length}페이지`}</p>}
    {page && page.items.length > 0 && <ul className="onboarding-rows">
      {page.items.map(item => <TeamBookAuditRow key={`${item.grantId}:${item.action}`} item={item}
        currentGeneration={fixedDevice?.generation}>
        <GrantAuditPair item={item} inventory={inventory} session={session} onAccessError={onAccessError}
          open={selectedPair === item} onToggle={() => setSelectedPair(current => current === item ? null : item)} />
      </TeamBookAuditRow>)}
    </ul>}
    <nav className="onboarding-actions" aria-label="팀 주소록 공유 이력 페이지">
      <button className="org-button" type="button" data-testid="team-audit-prev" onClick={() => navigate(true)}
        aria-disabled={!page || cursors.length === 1}>이전</button>
      <button className="org-button" type="button" data-testid="team-audit-next" onClick={() => navigate(false)}
        aria-disabled={!page?.nextCursor}>다음</button>
    </nav>
  </div>;
}

export function TeamBookAudit(props: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const { session, inventory, fixedDevice } = props;
  if (session.principal.role !== "admin" || !session.permissions.organization || !inventory.listTeamBookAudit) return null;

  return <section className="org-card onboarding-queue team-audit" aria-label="팀 주소록 공유 이력">
    <button className="org-button" type="button" data-testid="team-audit-toggle" aria-expanded={open}
      aria-controls={id} onClick={() => setOpen(value => !value)}>팀 주소록 공유 이력</button>
    <div id={id} hidden={!open}>{open && <AuditList
      key={JSON.stringify([session.scopeRevision, session.scope.sites.map(site => site.id),
        fixedDevice?.id, fixedDevice?.generation])} {...props} />}</div>
  </section>;
}
