import { useCallback, useId, useState } from "react";
import type {
  BatchHistoryItem, BatchHistoryPage, BatchHistoryResult, BatchHistoryState, BatchWatchPage, Inventory, InventoryError, ScopeRevision,
} from "./contracts.ts";
import { useImeForm } from "./useImeForm.ts";
import { useLoad } from "./useLoad.ts";

const FIRST_PAGE = [null] as const;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const stateLabels = {
  waiting: "대기 중",
  received: "수신 확인",
  expired: "만료됨",
  interrupted: "중단됨",
  cancelled: "취소됨",
  suspended: "보고 정지",
  busy: "기존 확인 진행 중",
  attention: "후속 점검 대상",
} satisfies Record<BatchHistoryState, string>;
const timeFormat = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "Asia/Seoul",
});

export function matchesBatchHistoryItem(item: BatchHistoryItem, page: BatchWatchPage, scopeRevision: ScopeRevision) {
  return page.scopeRevision === scopeRevision && page.operationId === item.operationId &&
    page.startedAt === item.startedAt && page.items.length === item.targetCount &&
    page.snapshotHash === item.snapshotHash;
}

export function settleBatchHistory(
  result: BatchHistoryResult, scopeRevision: ScopeRevision, cursors: readonly (string | null)[],
  onAccessError: (error: InventoryError) => void, expectedState?: BatchHistoryState,
): BatchHistoryResult {
  if (!result.ok) {
    if (result.error.status === 401 || result.error.status === 403) onAccessError(result.error);
    return result;
  }
  const { data } = result;
  const remaining = data.total - (cursors.length - 1) * 20;
  if (data.scopeRevision !== scopeRevision || data.state !== expectedState ||
      remaining < 0 || (remaining === 0 && cursors.length > 1) ||
      data.items.length !== Math.min(20, remaining) ||
      (remaining > 20 ? !data.nextCursor || cursors.includes(data.nextCursor) : data.nextCursor !== null)) {
    return UNAVAILABLE;
  }
  return result;
}

interface HistoryProps {
  readonly inventory: Pick<Inventory, "listWatchBatches">;
  readonly scopeRevision: ScopeRevision;
  readonly onAccessError: (error: InventoryError) => void;
  readonly pending: boolean;
  readonly unconfirmedId: string | null;
  readonly resultId: string;
  readonly onDiscard: () => void;
  readonly onOpen: (item: BatchHistoryItem, invalidate: () => void) => void;
}

export function BatchHistory(props: HistoryProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!props.inventory.listWatchBatches) return null;
  return <section className="rm-batch-watch-content" aria-label="내 일괄 보고 확인 작업">
    <button type="button" data-testid="batch-history-toggle" aria-expanded={open}
      aria-controls={id} onClick={() => {
        if (open) props.onDiscard();
        setOpen(!open);
      }}>내 작업 목록 {open ? "접기" : "펼치기"}</button>
    <div id={id} className="rm-batch-watch-content" hidden={!open}>
      {open && <BatchHistoryList {...props} />}
    </div>
  </section>;
}

function BatchHistoryList({
  inventory, scopeRevision, onAccessError, pending, unconfirmedId, resultId, onDiscard, onOpen,
}: HistoryProps) {
  const imeForm = useImeForm();
  const [device, setDevice] = useState("");
  const [selectedState, setSelectedState] = useState<BatchHistoryState | "">("");
  const stateDescriptionId = useId();
  const [request, setRequest] = useState({
    device: null as string | null, state: undefined as BatchHistoryState | undefined,
    cursors: FIRST_PAGE as readonly (string | null)[], version: 0,
  });
  const [dirty, setDirty] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const load = useCallback(async (signal: AbortSignal) => {
    const result = await inventory.listWatchBatches?.(
      {
        device: request.device, cursor: request.cursors.at(-1) ?? null,
        ...(request.state === undefined ? {} : { state: request.state }),
      }, { scopeRevision, signal },
    );
    // Forward access failures to the originating session before useLoad checks cancellation.
    return settleBatchHistory(result ?? UNAVAILABLE, scopeRevision, request.cursors, onAccessError, request.state);
  }, [inventory, scopeRevision, onAccessError, request]);
  const state = useLoad(String(request.version), dirty || invalid ? null : load);
  const page = !dirty && !invalid && state.kind === "ready" && !state.refreshing ? state.data : null;
  const failure = !dirty && !invalid && state.kind === "error" ? state.error : null;
  const expired = failure?.code === "cursor-expired";

  function change(
    filter: string | null, filterState: BatchHistoryState | undefined,
    cursors: readonly (string | null)[] = FIRST_PAGE,
  ) {
    onDiscard();
    setDirty(false);
    setInvalid(false);
    setRequest(current => ({ device: filter, state: filterState, cursors, version: current.version + 1 }));
  }

  return <>
    <form className="rm-batch-watch-content" {...imeForm} onSubmit={event => {
      event.preventDefault();
      change(device || null, selectedState || undefined);
    }}>
      <label>기기 ID
        <input type="search" data-testid="batch-history-device" value={device}
          maxLength={64} pattern={"[A-Za-z0-9_\\-]{1,64}"}
          autoComplete="off" autoCapitalize="off" spellCheck={false}
          onChange={event => {
            setDevice(event.currentTarget.value);
            setDirty(true);
            onDiscard();
          }} />
      </label>
      <label>보고 확인 상태
        <select className="rm-batch-history-state" data-testid="batch-history-state" value={selectedState}
          aria-describedby={stateDescriptionId} onChange={event => {
            setSelectedState(event.currentTarget.value as BatchHistoryState | "");
            setDirty(true);
            onDiscard();
          }}>
          <option value="">전체</option>
          {Object.entries(stateLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <p id={stateDescriptionId}>조건에 맞는 기기가 포함된 작업을 찾습니다. 결과 보기에서는 전체 대상을 표시하며, 상태는 검색 시점과 달라질 수 있습니다.</p>
      <div className="rm-batch-history-actions">
        <button type="submit" data-testid="batch-history-apply">검색</button>
        <button type="button" data-testid="batch-history-reset" onClick={() => {
          setDevice("");
          setSelectedState("");
          change(null, undefined);
        }}>초기화</button>
      </div>
    </form>
    {dirty ? <p role="status">검색을 적용하세요.</p>
      : invalid || failure ? <div role="alert" className="rm-batch-watch-content">
        <p>{invalid ? "작업 결과를 확인할 수 없습니다. 목록을 다시 조회하세요."
          : expired ? "작업 목록 페이지가 만료되었습니다."
            : failure?.status === 400 ? "기기 ID와 상태 조건을 확인하세요." : "작업 목록을 불러오지 못했습니다."}</p>
        <button type="button" onClick={() => change(request.device, request.state)}>
          {expired ? "첫 페이지로 돌아가기" : "목록 다시 조회"}
        </button>
      </div> : <p role="status">
        {page ? `총 ${page.total}건 · ${request.cursors.length}페이지` : "작업 목록을 불러오는 중입니다."}
        {page?.total === 0 && " · 조건에 맞는 작업이 없습니다."}
      </p>}
    <BatchHistoryRows page={page} pageNumber={request.cursors.length}
      pending={pending} unconfirmedId={unconfirmedId} resultId={resultId}
      onOpen={item => onOpen(item, () => setInvalid(true))}
      onPrevious={() => change(request.device, request.state, request.cursors.slice(0, -1))}
      onNext={() => {
        if (page?.nextCursor) change(request.device, request.state, [...request.cursors, page.nextCursor]);
      }} />
  </>;
}

export function BatchHistoryRows({ page, pageNumber, pending, unconfirmedId, resultId, onOpen, onPrevious, onNext }: {
  readonly page: BatchHistoryPage | null;
  readonly pageNumber: number;
  readonly pending: boolean;
  readonly unconfirmedId: string | null;
  readonly resultId: string;
  readonly onOpen: (item: BatchHistoryItem) => void;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}) {
  return <>
    {!!page?.items.length && <ul>
      {page.items.map(item => <li key={item.operationId} data-testid="batch-history-row">
        <dl>
          <dt>작업 ID</dt><dd><code>{item.operationId}</code></dd>
          <dt>시작 시각</dt><dd><time dateTime={item.startedAt}>{timeFormat.format(new Date(item.startedAt))} (KST)</time></dd>
          <dt>대상</dt><dd>{item.targetCount}대</dd>
        </dl>
        <button type="button" data-testid="batch-history-open" aria-controls={resultId}
          aria-label={`${item.operationId} 결과 보기`}
          disabled={pending || (unconfirmedId !== null && item.operationId !== unconfirmedId)}
          onClick={() => onOpen(item)}>결과 보기</button>
      </li>)}
    </ul>}
    <nav className="rm-batch-history-actions" aria-label="내 작업 목록 페이지">
      <button type="button" data-testid="batch-history-prev" disabled={!page || pageNumber <= 1}
        onClick={onPrevious}>이전</button>
      <button type="button" data-testid="batch-history-next" disabled={!page?.nextCursor}
        onClick={onNext}>다음</button>
    </nav>
  </>;
}
