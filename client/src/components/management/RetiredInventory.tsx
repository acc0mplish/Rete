import { useId, useRef, useState } from "react";
import type {
  EnrollmentEvent, Inventory, InventoryError, ManagementSession, RetiredInstallation, RetiredRecoveryState,
} from "./contracts.ts";
import { GenerationComparison, EnrollmentTime } from "./GenerationComparison.tsx";
import { RECOVERY_LABELS, RetiredRecoverySites } from "./RetiredRecoverySites.tsx";
import { RetiredShareAudit } from "./RetiredShareAudit.tsx";
import { readRecovery } from "./readRecovery.ts";
import { canDrillRetired, retiredDrill } from "./retiredDrill.ts";
import {
  buildRetiredFilters, canReadRetiredRecovery, useRetiredInventory, validRetiredGeneration,
} from "./useRetiredInventory.ts";
import type { RetiredReader } from "./useRetiredInventory.ts";
import { useImeForm } from "./useImeForm.ts";
import "./retired.css";

const EVENT_LABELS: Record<EnrollmentEvent["kind"], string> = {
  registered: "등록",
  moved: "이동",
  replaced: "교체",
  retired: "퇴역",
  reactivated: "재편입",
  baseline: "기준 기록",
};

type GenerationFilter = "all" | "current" | "older";

export function filterRetiredEvents(row: RetiredInstallation, filter: GenerationFilter) {
  if (filter === "all") return row.events;
  return row.events.filter(event => filter === "current"
    ? event.generation === row.generation
    : event.generation < row.generation);
}

export function RetiredHistory({ row, sites }: {
  row: RetiredInstallation;
  sites: ReadonlyMap<string, string>;
}) {
  const [filter, setFilter] = useState<GenerationFilter>("all");
  const events = filterRetiredEvents(row, filter);

  return (
    <div className="retired-history">
      <GenerationComparison generation={row.generation} events={row.events} retired />
      <label className="retired-generation-filter">
        등록 이력 세대
        <select data-testid="retired-generation-filter" value={filter}
          onChange={event => setFilter(event.target.value as GenerationFilter)}>
          <option value="all">전체</option>
          <option value="current">퇴역 세대</option>
          <option value="older">이전 세대들</option>
        </select>
      </label>
      <p role="status">
        등록 이력 {events.length}건 표시
        {events.length === 0 && " · 표시할 기록이 없습니다."}
      </p>
      {events.length > 0 && (
        <ol>
          {events.map((event, index) => (
            <li key={index}>
              {EVENT_LABELS[event.kind]} · {sites.get(event.siteId)} · {event.generation}세대
              {" · "}<EnrollmentTime retired value={event.recordedAt} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function RetiredRow({ row, sites, inventory, session, onAccessError, enableShareAudit }: RetiredInventoryProps & {
  row: RetiredInstallation;
  sites: ReadonlyMap<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <li className="retired-row" data-testid="retired-row">
      <strong>{row.id}</strong>
      <div>{sites.get(row.siteId)} · {row.generation}세대</div>
      <div>퇴역 <EnrollmentTime retired value={row.retiredAt} /></div>
      {row.recoveryAtRetirement !== undefined && (
        <div data-testid="retired-recovery-state">{RECOVERY_LABELS[row.recoveryAtRetirement]}</div>
      )}
      <button className="org-button" type="button" data-testid="retired-events"
        aria-expanded={open} aria-controls={id} aria-label={`${row.id} 등록 이력`}
        onClick={() => setOpen(value => !value)}>
        {open ? "이력 닫기" : "이력 보기"}
      </button>
      <div id={id} hidden={!open}>
        {open && <>
          <RetiredHistory row={row} sites={sites} />
          {enableShareAudit && <RetiredShareAudit
            key={JSON.stringify([session.principal.id, session.organization.id, session.scopeRevision,
              row.id, row.siteId, row.generation])}
            row={row} inventory={inventory} session={session} onAccessError={onAccessError} />}
        </>}
      </div>
    </li>
  );
}

interface RetiredInventoryProps {
  readonly inventory: RetiredReader & Pick<Inventory, "listTeamBookAudit">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly enableShareAudit?: boolean;
}

export function RetiredList({ inventory, session, onAccessError, enableShareAudit = false }: RetiredInventoryProps) {
  const imeForm = useImeForm();
  const [q, setQuery] = useState("");
  const [site, setSite] = useState("");
  const [retiredFrom, setRetiredFrom] = useState("");
  const [retiredTo, setRetiredTo] = useState("");
  const fromInput = useRef<HTMLInputElement>(null);
  const toInput = useRef<HTMLInputElement>(null);
  const [dateInputsValid, setDateInputsValid] = useState(true);
  const [dateReset, setDateReset] = useState(0);
  const [generation, setGeneration] = useState("");
  const [includeRecovery, setIncludeRecovery] = useState(false);
  const [includeRecoverySites, setIncludeRecoverySites] = useState(false);
  const [recoveryState, setRecoveryState] = useState<keyof typeof RECOVERY_LABELS | "">("");
  const dateHelpId = useId();
  const dateErrorId = useId();
  const generationErrorId = useId();
  const recoveryHelpId = useId();
  const recoveryAllowed = canReadRetiredRecovery(session);
  const recoveryEnabled = recoveryAllowed && includeRecovery;
  const datesValid = dateInputsValid && buildRetiredFilters(q, site, retiredFrom, retiredTo) !== null;
  const generationValid = validRetiredGeneration(generation);
  const dateDescription = datesValid ? dateHelpId : `${dateHelpId} ${dateErrorId}`;
  const {
    page, failure, pageNumber, version, filters, apply, reset, first, retry, previous, next,
  } = useRetiredInventory(inventory, session, onAccessError);
  const sites = new Map(session.scope.sites.map(option => [option.id, option.label.trim() || option.id]));
  const expired = failure?.code === "cursor-expired";
  const recoverySites = recoveryAllowed && filters.recovery === true && filters.recoverySites === true
    ? page?.recoverySites
    : undefined;
  const draft = !datesValid ? null : buildRetiredFilters(
    q, site, retiredFrom, retiredTo, generation, recoveryEnabled ? true : undefined,
    recoveryEnabled && recoveryState !== "" ? recoveryState : undefined,
    recoveryEnabled && includeRecoverySites ? true : undefined,
  );

  // Editing or clearing a partial date can leave value empty without firing change.
  function syncDates() {
    const from = fromInput.current;
    const to = toInput.current;
    if (!from || !to) return false;
    const valid = from.validity.valid && to.validity.valid;
    setDateInputsValid(valid);
    setRetiredFrom(from.value);
    setRetiredTo(to.value);
    return valid && from.value === retiredFrom && to.value === retiredTo;
  }

  function drill(siteId: string, state: RetiredRecoveryState) {
    if (!recoverySites || !sites.has(siteId) || !syncDates()) return;
    const selection = retiredDrill(filters, draft, recoverySites, siteId, state);
    if (!selection) return;
    setSite(siteId);
    setRecoveryState(state);
    apply(selection);
  }

  return (
    <div className="retired-list">
      <form className="retired-filters" {...imeForm} onSubmit={event => {
        event.preventDefault();
        if (syncDates() && draft) apply(draft);
      }}>
        <label>
          기기 ID
          <input type="search" value={q} onChange={event => setQuery(event.target.value)}
            maxLength={64} pattern={"[A-Za-z0-9_\\-]{1,64}"} title="영문, 숫자, 밑줄, 하이픈을 사용할 수 있습니다."
            data-testid="retired-search" />
        </label>
        <label>
          사업장
          <select value={site} onChange={event => setSite(event.target.value)} data-testid="retired-site">
            <option value="">전체 사업장</option>
            {Array.from(sites, ([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label>
          퇴역 세대
          <input type="text" inputMode="numeric" data-testid="retired-generation" value={generation}
            placeholder="전체" aria-invalid={!generationValid}
            aria-describedby={generationValid ? undefined : generationErrorId}
            onChange={event => setGeneration(event.target.value)} />
        </label>
        <label>
          퇴역 시작일
          <input key={dateReset} ref={fromInput} type="date" data-testid="retired-from" value={retiredFrom}
            aria-describedby={dateDescription} aria-invalid={!datesValid}
            onInput={syncDates} onChange={syncDates} onKeyUp={syncDates} onBlur={syncDates} />
        </label>
        <label>
          퇴역 종료일
          <input key={dateReset} ref={toInput} type="date" data-testid="retired-to" value={retiredTo}
            aria-describedby={dateDescription} aria-invalid={!datesValid}
            onInput={syncDates} onChange={syncDates} onKeyUp={syncDates} onBlur={syncDates} />
        </label>
        <p id={dateHelpId} className="retired-filter-note">
          마지막 퇴역일을 한국 시간(KST, UTC+09:00)으로 조회합니다. 시작일과 종료일을 모두 포함합니다.
          등록 이력은 조회 권한 범위에서 날짜 조건과 관계없이 표시합니다.
        </p>
        {!datesValid && <p id={dateErrorId} className="retired-filter-note" role="alert">
          날짜는 0001년부터 9999년까지 입력할 수 있습니다. 시작일은 종료일 이하여야 합니다.
        </p>}
        {!generationValid && <p id={generationErrorId} className="retired-filter-note" role="alert">
          퇴역 세대는 1부터 9007199254740991까지 앞에 0을 붙이지 않고 입력해 주세요.
        </p>}
        {recoveryAllowed && <>
          <label className="retired-recovery-option">
            <input type="checkbox" data-testid="retired-recovery" checked={includeRecovery}
              aria-describedby={recoveryHelpId} onChange={event => {
                setIncludeRecovery(event.target.checked);
                if (!event.target.checked) {
                  setRecoveryState("");
                  setIncludeRecoverySites(false);
                }
              }} />
            <span>퇴역 당시 현장 회수 기록 포함</span>
          </label>
          <p id={recoveryHelpId} className="retired-filter-note">
            관리자가 남긴 퇴역 당시 기록입니다. 이 기록은 원격 차단이나 세션 종료를 증명하지 않습니다.
          </p>
          {recoveryEnabled && <label className="retired-recovery-filter">
            회수 상태
            <select data-testid="retired-recovery-filter" value={recoveryState}
              onChange={event => setRecoveryState(event.target.value as typeof recoveryState)}>
              <option value="">전체</option>
              {Object.entries(RECOVERY_LABELS).map(([state, label]) => (
                <option key={state} value={state}>{label}</option>
              ))}
            </select>
          </label>}
          {recoveryEnabled && <label className="retired-recovery-option">
            <input type="checkbox" data-testid="retired-recovery-sites" checked={includeRecoverySites}
              onChange={event => setIncludeRecoverySites(event.target.checked)} />
            <span>사업장별 회수 집계</span>
          </label>}
        </>}
        <div className="retired-actions">
          <button className="org-button" type="submit" data-testid="retired-apply">적용</button>
          <button className="org-button" type="button" data-testid="retired-reset" onClick={() => {
            setQuery("");
            setSite("");
            setRetiredFrom("");
            setRetiredTo("");
            setDateInputsValid(true);
            setDateReset(value => value + 1);
            setGeneration("");
            setIncludeRecovery(false);
            setIncludeRecoverySites(false);
            setRecoveryState("");
            reset();
          }}>초기화</button>
        </div>
      </form>

      <p className="retired-filter-note" data-testid="retired-applied">
        적용된 조건 · 기기 ID {filters.q || "전체"} · 사업장 {sites.get(filters.site ?? "") ?? "전체"}
        {" · "}퇴역 세대 {filters.generation ?? "전체"}
        {" · "}시작일 {filters.retiredFrom ?? "제한 없음"} · 종료일 {filters.retiredTo ?? "제한 없음"}
        {recoveryAllowed && filters.recovery === true && " · 퇴역 당시 현장 회수 기록 포함"}
        {recoveryAllowed && filters.recovery === true && (
          <>{" · "}회수 상태 {filters.recoveryState === undefined ? "전체" : RECOVERY_LABELS[filters.recoveryState]}</>
        )}
        {recoveryAllowed && filters.recoverySites === true && " · 사업장별 회수 집계"}
      </p>

      {failure ? (
        <div role="alert">
          <p>{expired ? "목록 페이지가 만료되었습니다." : "퇴역 기기를 조회할 수 없습니다."}</p>
          <p>{readRecovery(failure.code, expired)}</p>
          <button className="org-button" type="button" onClick={expired ? first : retry}>
            {expired ? "첫 페이지로 돌아가기" : "다시 시도"}
          </button>
        </div>
      ) : (
        <p role="status">
          {page ? `총 ${page.total}대 · ${pageNumber}페이지` : "퇴역 기기를 불러오는 중입니다."}
          {page?.items.length === 0 && " · 조건에 맞는 퇴역 기기가 없습니다."}
        </p>
      )}

      {recoverySites && (
        <RetiredRecoverySites rows={recoverySites} sites={sites}
          canDrill={canDrillRetired(filters, draft)} onDrill={drill} />
      )}

      {page && page.items.length > 0 && (
        <ul className="retired-rows" key={version}>
          {page.items.map(row => (
            <RetiredRow key={JSON.stringify([row.id, row.generation, row.retiredAt])} row={row} sites={sites}
              inventory={inventory} session={session} onAccessError={onAccessError} enableShareAudit={enableShareAudit} />
          ))}
        </ul>
      )}

      <nav className="retired-actions" aria-label="퇴역 기기 페이지">
        <button type="button" className="org-button" data-testid="retired-prev"
          aria-disabled={!page || pageNumber === 1} onClick={previous}>이전</button>
        <button type="button" className="org-button" data-testid="retired-next"
          aria-disabled={!page?.nextCursor} onClick={next}>다음</button>
      </nav>
    </div>
  );
}

export function RetiredInventory(props: RetiredInventoryProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="org-card retired-inventory" aria-label="퇴역 기기">
      <button className="org-button" type="button" data-testid="retired-toggle"
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
        퇴역 기기
      </button>
      <div id={id} hidden={!open}>
        {open && (props.inventory.listRetired
          ? <RetiredList {...props} />
          : <p role="status">퇴역 기기를 조회할 수 없습니다.</p>)}
      </div>
    </section>
  );
}
