import { useCallback, useId, useState } from "react";
import type {
  FieldQueuePage, FieldQueueQuery, Inventory, InventoryError, InventoryResult, LiveInventoryRequest,
  ManagementSession, OrganizationViewProps,
} from "./contracts.ts";
import { fieldQueueCount } from "./fieldQueueCount.ts";
import { recoveryStates } from "./recoveryStates.ts";
import { useImeForm } from "./useImeForm.ts";
import { useLoad } from "./useLoad.ts";
import "./onboarding.css";
import "./fieldQueue.css";

type Filters = Omit<FieldQueueQuery, "cursor">;
const PAGE_SIZE = 20;
const DEFAULT_FILTERS: Filters = { q: "", site: null, state: "all" };
const stateLabels = { all: "전체 상태", ...recoveryStates };
const states = ["all", "none", "pending", "confirmed"] as const;
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", hourCycle: "h23", timeZone: "Asia/Seoul",
});
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

interface QueueProps {
  readonly inventory: Pick<Inventory<LiveInventoryRequest>, "listFieldRecovery">;
  readonly session: ManagementSession;
  readonly checking: boolean;
  readonly onAccessError: (error: InventoryError) => void;
  readonly onBrowseClients?: OrganizationViewProps["onBrowseClients"];
}

function QueueList({ inventory, session, onAccessError, onBrowseClients, checking }: QueueProps) {
  const imeForm = useImeForm();
  const [draft, setDraft] = useState(DEFAULT_FILTERS);
  const [request, setRequest] = useState<{ filters: Filters; cursors: (string | null)[] } | null>(
    { filters: DEFAULT_FILTERS, cursors: [null] },
  );
  const { scopeRevision, scope: { sites } } = session;

  const read = useCallback(async (signal: AbortSignal): Promise<InventoryResult<FieldQueuePage>> => {
    if (!request || !inventory.listFieldRecovery) return UNAVAILABLE;
    const { filters, cursors } = request;
    const cursor = cursors.at(-1) ?? null;
    if (filters.site !== null && !sites.some(site => site.id === filters.site)) return UNAVAILABLE;
    const result = await inventory.listFieldRecovery({ ...filters, cursor }, { scopeRevision, signal });
    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    if (signal.aborted) return UNAVAILABLE;
    if (!result.ok) return result;
    const page = result.data;
    const remaining = page.total - (cursors.length - 1) * PAGE_SIZE;
    const allowed = new Set(sites.map(site => site.id));
    if (page.scopeRevision !== scopeRevision ||
        remaining < 0 || (remaining === 0 && cursors.length > 1) ||
        page.items.length !== Math.min(remaining, PAGE_SIZE) ||
        (page.nextCursor !== null) !== (remaining > PAGE_SIZE) ||
        (page.nextCursor !== null && cursors.includes(page.nextCursor)) ||
        page.items.some(row => !allowed.has(row.siteId) || (filters.site !== null && row.siteId !== filters.site))) {
      return UNAVAILABLE;
    }
    return result;
  }, [request, inventory, scopeRevision, sites, onAccessError]);

  const load = useLoad(scopeRevision, request ? read : null, checking);
  const page = request && load.kind === "ready" && !load.refreshing ? load.data : null;
  const failure = request && load.kind === "error" ? load.error : null;
  const expired = failure?.code === "cursor-expired";
  const accessDenied = failure?.status === 401 || failure?.status === 403;
  const cursors = request?.cursors ?? [];
  const siteLabels = new Map(sites.map(site => [site.id, site.label.trim() || site.id]));

  function edit(change: Partial<Filters>) {
    setDraft(previous => ({ ...previous, ...change }));
    setRequest(null);
  }

  function first(filters: Filters) {
    setRequest({ filters, cursors: [null] });
  }

  return (
    <div className="onboarding-list">
      <p>관리 보고를 정지한 기기의 현재 회수 상태입니다. 원격 접속 차단 여부는 별도로 관리됩니다.</p>
      <form className="onboarding-filters" {...imeForm} onSubmit={event => {
        event.preventDefault();
        if (!checking) first(draft);
      }}>
        <label>
          기기 ID
          <input type="search" data-testid="field-queue-search" value={draft.q} disabled={checking}
            maxLength={64} pattern={"[A-Za-z0-9_\\-]{1,64}"}
            title="영문, 숫자, 밑줄, 하이픈을 사용할 수 있습니다."
            onChange={event => edit({ q: event.currentTarget.value })} />
        </label>
        <label>
          사업장
          <select data-testid="field-queue-site" value={draft.site ?? ""} disabled={checking}
            onChange={event => edit({ site: event.currentTarget.value || null })}>
            <option value="">전체 사업장</option>
            {Array.from(siteLabels, ([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label>
          회수 상태
          <select data-testid="field-queue-state" value={draft.state} disabled={checking} onChange={event => {
            const value = event.currentTarget.value;
            edit({ state: states.find(state => state === value) ?? "all" });
          }}>
            {states.map(state => <option key={state} value={state}>{stateLabels[state]}</option>)}
          </select>
        </label>
        <div className="onboarding-actions">
          <button className="org-button" type="submit" data-testid="field-queue-apply" disabled={checking}>적용</button>
          <button className="org-button" type="button" data-testid="field-queue-reset" disabled={checking} onClick={() => {
            setDraft(DEFAULT_FILTERS);
            first(DEFAULT_FILTERS);
          }}>초기화</button>
        </div>
      </form>

      {checking ? <p role="status">세션을 확인하는 중입니다.</p>
        : !request ? <p role="status">변경한 조건을 적용해 주세요.</p> : failure ? (
        <div role="alert">
          <p>{expired ? "목록 페이지가 만료되었습니다."
            : accessDenied ? "현장 회수 목록을 조회할 권한이 없습니다."
            : "현장 회수 목록을 조회할 수 없습니다."}</p>
          {!accessDenied && <button className="org-button" type="button" data-testid="field-queue-first"
            onClick={() => first(request.filters)}>{expired ? "첫 페이지로 돌아가기" : "다시 시도"}</button>}
        </div>
      ) : page ? (
        <>
          <div className="onboarding-counts" data-testid="field-queue-counts">
            <p>{fieldQueueCount(page.counts.none + page.counts.pending + page.counts.confirmed)} · 회수 상태 조건 적용 전</p>
            <p>{recoveryStates.none} {page.counts.none}대 · {recoveryStates.pending} {page.counts.pending}대 ·
              {" "}{recoveryStates.confirmed} {page.counts.confirmed}대</p>
          </div>
          <p role="status">총 {page.total}대 · {cursors.length}페이지
            {page.items.length === 0 && " · 조건에 맞는 기기가 없습니다."}</p>
          {page.items.length > 0 && <ul className="onboarding-rows">
            {page.items.map(row => <li className="onboarding-row" key={row.id} data-testid="field-queue-row">
              <strong>{row.name}</strong>
              <div>기기 ID {row.id}</div>
              <div>등록 {row.generation}세대</div>
              <div>사업장 {siteLabels.get(row.siteId)}</div>
              <div>{recoveryStates[row.state]}</div>
              {row.changedAt !== null && <div>상태 변경 시각{" "}
                <time dateTime={row.changedAt}>{timestamps.format(new Date(row.changedAt))} KST</time>
              </div>}
              {onBrowseClients && <button className="org-button" type="button"
                onClick={() => onBrowseClients(row.siteId, null)}>사업장 전체 기기 보기</button>}
            </li>)}
          </ul>}
          <div className="onboarding-actions">
            <button className="org-button" type="button" data-testid="field-queue-prev" disabled={cursors.length <= 1}
              onClick={() => setRequest({ filters: request.filters, cursors: cursors.slice(0, -1) })}>이전</button>
            <button className="org-button" type="button" data-testid="field-queue-next" disabled={page.nextCursor === null}
              onClick={() => {
                if (page.nextCursor !== null) {
                  setRequest({ filters: request.filters, cursors: [...cursors, page.nextCursor] });
                }
              }}>다음</button>
          </div>
        </>
      ) : <p role="status">현장 회수 목록을 불러오는 중입니다.</p>}
    </div>
  );
}

export function FieldRecoveryQueue(props: QueueProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <section className="org-card onboarding-queue rm-field-queue" aria-label="현장 회수 목록">
      <button className="org-button" type="button" data-testid="field-queue-toggle" aria-expanded={open}
        aria-controls={id} disabled={props.checking} onClick={() => setOpen(value => !value)}>현장 회수 목록</button>
      <div id={id} hidden={!open}>{open && <QueueList {...props} />}</div>
    </section>
  );
}
