import { Fragment, useId, useLayoutEffect, useReducer, useRef, useState } from "react";
import type {
  BatchHistoryItem, BatchWatchItem, BatchWatchPage, BatchWatchRequest, BatchWatchResult, DeviceRow,
  DeviceId, Inventory, InventoryError, ScopeRevision,
} from "./contracts.ts";
import { BatchDevice, useBatchDevice } from "./BatchDevice.tsx";
import { BatchHistory, matchesBatchHistoryItem } from "./BatchHistory.tsx";
import { BatchAttemptRow, BatchAttemptSummary } from "./BatchAttempts.tsx";
import { AttemptFilters } from "./AttemptFilters.tsx";
import { attemptEvidence, type AttemptKind } from "./attemptEvidence.ts";
import { attemptLabels } from "./attemptLabels.ts";
import { BatchBuildRow, BatchBuildSummary } from "./BatchBuilds.tsx";
import { BatchVersionRow, BatchVersionSummary } from "./BatchVersions.tsx";
import { BatchFollowUpRow, BatchFollowUpSummary, CurrentStatusFilter } from "./BatchFollowUp.tsx";
import { BatchImpact } from "./BatchImpact.tsx";
import { followUpCounts, type StatusFilter } from "./followUpStatus.ts";
import { ReceiptTimingFilter, timingLabels } from "./BatchReceiptTiming.tsx";
import { receiptTiming, receiptTimingCounts, type ReceiptTiming } from "./batchReceiptTiming.ts";
import { RecheckBar, RecheckChoice } from "./BatchRecheck.tsx";
import { RetryLinks, type RetryLinkDirection } from "./RetryLinks.tsx";
import { RetryNotice } from "./RetryNotice.tsx";
import { RetryPanel } from "./RetryPanel.tsx";
import { matchesRetryResult, prepareWatchRetry, retryNoticeKind, type RetryPlan } from "./prepareWatchRetry.ts";
import { watchTime } from "./WatchAttempts.tsx";
import { canRecheck, compareRecheck, type RecheckRow } from "./batchRecheck.ts";
import { batchImpact, filterWatchItems, manualAttemptIds, watchAdvice } from "./batchTriage.ts";
import { useImeForm } from "./useImeForm.ts";
import "./batchWatch.css";
import "./batchRecheck.css";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const labels = {
  suspended: "보고 정지",
  busy: "기존 확인 진행 중",
  waiting: "대기 중",
  received: "수신 확인",
  cancelled: "취소됨",
  expired: "만료됨",
  interrupted: "중단됨",
} satisfies Record<BatchWatchItem["state"], string>;
const states = Object.keys(labels) as BatchWatchItem["state"][];
type Filter = "all" | BatchWatchItem["state"];
interface WatchFilters {
  state: Filter;
  query: string;
  attentionOnly: boolean;
}
const emptyFilters: WatchFilters = { state: "all", query: "", attentionOnly: false };
const messages = {
  400: "작업 ID 또는 대상 정보가 올바르지 않습니다.",
  404: "확인할 수 있는 작업 또는 대상이 없습니다.",
  409: "선택한 기기 정보가 변경되었습니다. 목록을 갱신하고 다시 선택하세요.",
  503: "작업을 조회하지 못했습니다. 작업 ID로 다시 조회하세요.",
};
export function batchWatchTargets(rows: readonly Pick<DeviceRow, "id" | "editVersion">[]): BatchWatchRequest["targets"] | null {
  if (rows.length < 1 || rows.length > 100) return null;
  const targets = [];
  for (const { id, editVersion } of rows) {
    if (!editVersion) return null;
    targets.push({ id, editVersion });
  }
  return targets;
}

interface WatchState {
  input: string;
  unconfirmedId: string | null;
  page: BatchWatchPage | null;
  error: keyof typeof messages | null;
  pending: boolean;
  filters: WatchFilters;
  recheck?: { ids: readonly DeviceId[]; results: readonly RecheckRow[] | null };
  retryPlan?: RetryPlan;
  retry?: { plan: RetryPlan; kind: ReturnType<typeof retryNoticeKind> };
}

const emptyWatch: WatchState = {
  input: "", unconfirmedId: null, page: null, error: null, pending: false, filters: emptyFilters,
};
type Action =
  | { type: "reset" | "leave" | "discard" | "discard-attempts" | "detail-missing" }
  | { type: "edit"; input: string }
  | { type: "filter"; filters: WatchFilters }
  | { type: "toggle-recheck"; id: DeviceId }
  | { type: "begin"; startId?: string; historyId?: string; retryPlan?: RetryPlan }
  | { type: "success"; page: BatchWatchPage; comparison?: readonly RecheckRow[]; retryPlan?: RetryPlan }
  | { type: "failure"; start: boolean; status: keyof typeof messages };

export function canLeaveWatch(state: WatchState) {
  return state.error === 404 && state.input.trim() === state.unconfirmedId;
}

export function batchWatchReducer(state: WatchState = emptyWatch, action: Action): WatchState {
  switch (action.type) {
    case "reset": return emptyWatch;
    case "leave": return canLeaveWatch(state) ? emptyWatch : state;
    case "discard-attempts": return {
      ...state, page: state.page?.asOf === undefined && state.page?.links === undefined ? state.page : null,
      retryPlan: undefined,
      recheck: undefined, retry: state.unconfirmedId ? state.retry : undefined,
    };
    case "discard": return {
      ...state, page: null, recheck: undefined, pending: false, error: canLeaveWatch(state) ? 404 : null,
      retryPlan: undefined, retry: state.unconfirmedId ? state.retry : undefined,
    };
    case "detail-missing": return {
      ...state, page: null, recheck: undefined, error: 404, retryPlan: undefined,
      retry: state.unconfirmedId ? state.retry : undefined,
    };
    case "edit": return {
      ...state, input: action.input, page: null, recheck: undefined, error: null,
      retryPlan: undefined, retry: state.unconfirmedId ? state.retry : undefined,
      filters: action.input.trim() === state.input.trim() ? state.filters : emptyFilters,
    };
    case "filter": return {
      ...state, filters: action.filters, recheck: undefined, retryPlan: undefined,
      retry: state.unconfirmedId ? state.retry : undefined,
    };
    case "toggle-recheck": {
      const ids = state.recheck?.ids ?? [];
      const selected = ids.includes(action.id) ? ids.filter(id => id !== action.id) : [...ids, action.id];
      return { ...state, retryPlan: undefined, recheck: { ids: selected, results: state.recheck?.results ?? null } };
    }
    case "begin": {
      const input = action.startId ?? action.historyId ?? state.input;
      const keepRetry = !action.startId && (state.unconfirmedId !== null ||
        (state.retry?.kind === "started" && input.trim() === state.retry.plan.body.operationId));
      return {
        ...emptyWatch, pending: true, input,
        unconfirmedId: action.startId ?? state.unconfirmedId,
        filters: action.startId || action.historyId ? emptyFilters : state.filters,
        retry: action.retryPlan ? { plan: action.retryPlan, kind: "unknown" } : keepRetry ? state.retry : undefined,
      };
    }
    case "success": return {
      ...state, pending: false, page: action.page,
      filters: action.comparison ? emptyFilters : state.filters,
      recheck: action.comparison ? { ids: [], results: action.comparison } : undefined,
      retryPlan: action.retryPlan,
      retry: state.retry && state.unconfirmedId === action.page.operationId
        ? { ...state.retry, kind: retryNoticeKind(null, false) } : state.retry,
      unconfirmedId: state.unconfirmedId === action.page.operationId ? null : state.unconfirmedId,
    };
    case "failure": return {
      ...state, pending: false, recheck: undefined,
      unconfirmedId: action.start && action.status !== 503 ? null : state.unconfirmedId,
      error: action.start && action.status === 503 ? null : action.status,
      retry: state.retry && action.start
        ? { ...state.retry, kind: retryNoticeKind(action.status, action.status === 503) } : state.retry,
    };
  }
}

export function canReadBatchWatch(operationId: string, unconfirmedId: string | null) {
  return UUID_V4.test(operationId) && (unconfirmedId === null || operationId === unconfirmedId);
}

export function settleBatchWatch(result: BatchWatchResult | undefined, request: {
  signal: AbortSignal; scopeRevision: ScopeRevision; operationId: string; start: boolean; summary?: BatchHistoryItem;
  includeAttempts?: boolean; includeFollowUp?: boolean; includeBuilds?: boolean; includeLinks?: boolean;
  includeVersions?: boolean;
  backlink?: { direction: RetryLinkDirection; previous: BatchWatchPage };
  recheck?: { before: BatchWatchPage; ids: readonly DeviceId[] };
  retry?: RetryPlan;
}, onAccessError: (error: InventoryError) => void, invalidateHistory?: () => void): Action | null {
  const failure = result && !result.ok ? result.error : null;
  if (failure?.status === 401 || failure?.status === 403) {
    // ManagementShell guards this callback by session even after panel unmount.
    onAccessError(failure);
    return request.signal.aborted ? null : { type: "reset" };
  }
  if (request.signal.aborted) return null;
  if (result?.ok && result.data.scopeRevision === request.scopeRevision && result.data.operationId === request.operationId) {
    const { asOf, attempts, followUp, builds, links, versions } = result.data;
    const includeAttempts = request.includeAttempts === true;
    const includeFollowUp = request.includeFollowUp === true;
    const includeBuilds = request.includeBuilds === true;
    const includeLinks = request.includeLinks === true;
    const includeVersions = request.includeVersions === true;
    const matchesMode = [includeAttempts, includeFollowUp, includeBuilds, includeLinks, includeVersions]
      .filter(Boolean).length <= 1
      && (asOf !== undefined) === (includeAttempts || includeFollowUp || includeBuilds || includeVersions)
      && (attempts !== undefined) === includeAttempts
      && (followUp !== undefined) === (includeFollowUp || includeBuilds || includeVersions)
      && (builds !== undefined) === includeBuilds
      && (links !== undefined) === includeLinks
      && (versions !== undefined) === includeVersions;
    const { backlink } = request;
    const reverse = backlink?.direction === "parent"
      ? links?.children.find(item => item.operationId === backlink.previous.operationId)
      : links?.parent;
    if (matchesMode && (!request.summary || matchesBatchHistoryItem(request.summary, result.data, request.scopeRevision)) &&
        (!backlink || (reverse && matchesBatchHistoryItem(reverse, backlink.previous, request.scopeRevision))) &&
        (!request.retry || matchesRetryResult(request.retry, result.data))) {
      if (!request.recheck) return { type: "success", page: result.data };
      const comparison = compareRecheck(request.recheck.before, result.data, request.recheck.ids);
      if (comparison) return { type: "success", page: result.data, comparison };
    }
  }
  if (request.summary) invalidateHistory?.();
  return { type: "failure", start: request.start, status: failure?.status ?? 503 };
}

export function BatchWatch({ rows, inventory, scopeRevision, checking, checkingTargets, onAccessError }: {
  readonly rows: readonly Pick<DeviceRow, "id" | "editVersion">[];
  readonly inventory: Pick<Inventory, "startWatchBatch" | "retryWatchBatch" | "getWatchBatch" | "listWatchBatches" | "getBatchDevice">;
  readonly scopeRevision: ScopeRevision;
  readonly checking: boolean;
  readonly checkingTargets: boolean;
  readonly onAccessError: (error: InventoryError) => void;
}) {
  const imeForm = useImeForm();
  const contentId = useId();
  const [open, setOpen] = useState(false);
  const [state, dispatch] = useReducer(batchWatchReducer, emptyWatch);
  const { input, unconfirmedId, page, error, pending, retryPlan, retry } = state;
  const active = useRef<{ controller: AbortController; start: boolean; selected: boolean } | null>(null);
  const fromHistory = useRef(false);
  const resultId = useId();
  const targets = batchWatchTargets(rows);
  const selectionKey = JSON.stringify(rows.map(({ id, editVersion }) => [id, editVersion]));
  const canStart = !checking && !checkingTargets && targets !== null && !unconfirmedId && !!inventory.startWatchBatch;
  const readId = input.trim();
  const canRead = !checking && canReadBatchWatch(readId, unconfirmedId) && !!inventory.getWatchBatch;
  const canReadLinks = open && canRead && !checkingTargets && unconfirmedId === null && !pending;
  const canRetry = open && !checking && !checkingTargets && !unconfirmedId &&
    !!inventory.retryWatchBatch && !!inventory.getWatchBatch;

  useLayoutEffect(() => {
    fromHistory.current = false;
    dispatch({ type: "reset" });
    return () => {
      active.current?.controller.abort();
      active.current = null;
    };
  }, [inventory, scopeRevision, onAccessError]);

  function discardResult(historyOnly: boolean) {
    if ((historyOnly && !fromHistory.current) || active.current?.start) return;
    active.current?.controller.abort();
    active.current = null;
    fromHistory.current = false;
    dispatch({ type: "discard" });
  }

  useLayoutEffect(() => {
    if (checking) discardResult(true);
  }, [checking]);
  useLayoutEffect(() => {
    if (active.current?.selected) discardResult(false);
    else dispatch({ type: "discard-attempts" });
  }, [selectionKey, checking, checkingTargets]);

  async function query(body: BatchWatchRequest | null, summary?: BatchHistoryItem, invalidateHistory?: () => void,
    mode?: "attempts" | "followUp" | "builds" | "versions" | "recheck" | "links", plan?: RetryPlan,
    linkDirection?: RetryLinkDirection) {
    if (active.current || checking) return;
    if (mode === "links" && !canReadLinks) return;
    let recheck: Parameters<typeof settleBatchWatch>[1]["recheck"];
    if (mode === "recheck") {
      if (!open || checkingTargets || !page?.asOf || !page.followUp || page.builds || page.versions ||
          !state.recheck?.ids.length) return;
      const selected = new Set(state.recheck.ids);
      recheck = { before: page, ids: page.items.filter(item => selected.has(item.id)).map(item => item.id) };
    }
    const operationId = plan?.body.operationId ?? body?.operationId ?? summary?.operationId ??
      recheck?.before.operationId ?? readId;
    if (plan ? !canRetry || plan !== retryPlan :
      body ? !canStart : !inventory.getWatchBatch || !canReadBatchWatch(operationId, unconfirmedId)) return;
    const controller = new AbortController();
    const options = mode === "attempts" ? { includeAttempts: true } :
      mode === "followUp" || mode === "recheck" ? { includeFollowUp: true } :
      mode === "builds" ? { includeBuilds: true } :
      mode === "versions" ? { includeVersions: true } :
      mode === "links" ? { includeLinks: true } : {};
    const backlink = linkDirection && page ? { direction: linkDirection, previous: page } : undefined;
    const request = { scopeRevision, signal: controller.signal, ...options };
    const job = { controller, start: body !== null || plan !== undefined, selected: mode !== undefined };
    active.current = job;
    fromHistory.current = summary !== undefined;
    dispatch({ type: "begin", startId: job.start ? operationId : undefined,
      historyId: summary?.operationId, retryPlan: plan });
    let result: BatchWatchResult | undefined;
    try {
      result = plan ? await inventory.retryWatchBatch?.(plan.parentId, plan.body, request) :
        body ? await inventory.startWatchBatch?.(body, request) :
        await inventory.getWatchBatch?.(operationId, request);
    } catch {
      // The server may already have created a batch.
    }
    const expectedRetry = plan ?? (operationId === unconfirmedId ? retry?.plan : undefined);
    const action = settleBatchWatch(
      result, { ...request, operationId, start: job.start, summary, backlink, recheck, retry: expectedRetry },
      onAccessError, invalidateHistory,
    );
    if (active.current !== job) return;
    active.current = null;
    if (!action) return;
    if (action.type === "success" && recheck && canRetry && typeof globalThis.crypto?.randomUUID === "function") {
      const candidate = prepareWatchRetry(recheck.before, action.page, recheck.ids, crypto.randomUUID());
      if (candidate) action.retryPlan = candidate;
    }
    dispatch(action);
  }

  return <section className="rm-batch-watch" aria-label="다음 정기 보고 일괄 확인">
    <button type="button" data-testid="batch-watch-toggle" aria-expanded={open}
      aria-controls={contentId} onClick={() => {
        if (open) discardResult(false);
        setOpen(!open);
      }}>다음 정기 보고 일괄 확인 {open ? "접기" : "펼치기"}</button>
    <div id={contentId} className="rm-batch-watch-content" hidden={!open}>
      <p>선택 {rows.length}대. 한 번에 1~100대까지, 15분 동안 서버가 수락하는 다음 정기 보고를 확인합니다.</p>
      <p>서버에서만 대기합니다. 이 결과로 접속, 배포, 복구 성공 여부를 판단할 수 없습니다.</p>
      <button type="button" data-testid="batch-watch-start" disabled={!canStart || pending}
        onClick={() => {
          if (canStart && targets && !active.current) void query({ operationId: crypto.randomUUID(), targets });
        }}>{rows.length}대 확인 시작</button>
      <form className="rm-batch-watch-content" {...imeForm} onSubmit={event => {
        event.preventDefault();
        if (canRead && !pending) void query(null);
      }}>
        <label>작업 ID
          <input data-testid="batch-watch-id" value={input} disabled={pending}
            autoComplete="off" autoCapitalize="off" spellCheck={false} onChange={event =>
              dispatch({ type: "edit", input: event.currentTarget.value })} />
        </label>
        <div className="rm-batch-history-actions">
          <button type="submit" data-testid="batch-watch-read" disabled={!canRead || pending}>작업 조회</button>
          <button type="button" data-testid="batch-watch-links" disabled={!canReadLinks}
            onClick={() => { void query(null, undefined, undefined, "links"); }}>재확인 이력</button>
          <button type="button" data-testid="batch-watch-attempts" disabled={!canRead || pending}
            onClick={() => { if (canRead && !pending) void query(null, undefined, undefined, "attempts"); }}>설치본 시도 조회</button>
          <button type="button" data-testid="batch-watch-follow-up" disabled={!canRead || pending}
            onClick={() => { if (canRead && !pending) void query(null, undefined, undefined, "followUp"); }}>후속 점검</button>
          <button type="button" data-testid="batch-watch-builds" disabled={!canRead || pending}
            onClick={() => { if (canRead && !pending) void query(null, undefined, undefined, "builds"); }}>최신 빌드 근거 조회</button>
          <button type="button" data-testid="batch-watch-versions" disabled={!canRead || pending}
            onClick={() => { if (canRead && !pending) void query(null, undefined, undefined, "versions"); }}>보고 버전 대조</button>
        </div>
      </form>
      {pending && <p role="status">확인 중입니다.</p>}
      {!pending && error !== null && <p role="alert">{messages[error]}</p>}
      {!pending && unconfirmedId && !retry && <p role="status">
        시작 결과 미확인. 작업 ID <code>{unconfirmedId}</code>로 조회하세요.
      </p>}
      {!pending && retry && <RetryNotice parentId={retry.plan.parentId}
        operationId={retry.plan.body.operationId} kind={retry.kind} />}
      {canLeaveWatch(state) && <div>
        <p>작업이 현재 조회 권한 범위를 벗어났을 수 있습니다. 미확인을 해제해도 기존 작업은 취소되지 않으며 새 작업과 겹칠 수 있습니다.</p>
        <button type="button" data-testid="batch-watch-leave" onClick={() => dispatch({ type: "leave" })}>
          미확인 해제하고 새 작업 준비
        </button>
      </div>}
      {open && !checking && inventory.listWatchBatches && inventory.getWatchBatch && <BatchHistory
        key={scopeRevision} inventory={inventory} scopeRevision={scopeRevision} onAccessError={onAccessError}
        pending={pending} unconfirmedId={unconfirmedId} resultId={resultId}
        onDiscard={() => discardResult(true)}
        onOpen={(summary, invalidate) => { void query(null, summary, invalidate); }} />}
      <div id={resultId} className="rm-batch-watch-content">
        {canReadLinks && page?.links && <RetryLinks links={page.links}
          onOpen={(summary, direction) => { void query(null, summary, undefined, "links", undefined, direction); }} />}
        {page && <BatchWatchResultView key={selectionKey} page={page} filters={state.filters}
          readDevice={open && !checking && !checkingTargets ? inventory.getBatchDevice : undefined}
          onAccessError={onAccessError} onDeviceMissing={() => dispatch({ type: "detail-missing" })}
          recheck={open && canRead && !checkingTargets ? {
            ids: state.recheck?.ids ?? [],
            results: state.recheck?.results ?? null,
            onToggle: id => dispatch({ type: "toggle-recheck", id }),
            onCheck: () => { void query(null, undefined, undefined, "recheck"); },
          } : undefined}
          onFilter={filters => dispatch({ type: "filter", filters })} />}
        {canRetry && retryPlan && <RetryPanel key={retryPlan.body.operationId} plan={retryPlan}
          onStart={plan => { void query(null, undefined, undefined, undefined, plan); }} />}
      </div>
    </div>
  </section>;
}

export function BatchWatchResults({ page }: { readonly page: BatchWatchPage }) {
  return <StandaloneBatchWatchResults key={JSON.stringify([page.scopeRevision, page.operationId])} page={page} />;
}

function StandaloneBatchWatchResults({ page }: { readonly page: BatchWatchPage }) {
  const [filters, setFilters] = useState(emptyFilters);
  return <BatchWatchResultView page={page} filters={filters} onFilter={setFilters} />;
}

function BatchWatchResultView({ page, filters, onFilter, readDevice, onAccessError, onDeviceMissing, recheck }: {
  readonly page: BatchWatchPage;
  readonly filters: WatchFilters;
  readonly onFilter: (filters: WatchFilters) => void;
  readonly readDevice?: Inventory["getBatchDevice"];
  readonly onAccessError?: (error: InventoryError) => void;
  readonly onDeviceMissing?: () => void;
  readonly recheck?: {
    ids: readonly DeviceId[];
    results: readonly RecheckRow[] | null;
    onToggle: (id: DeviceId) => void;
    onCheck: () => void;
  };
}) {
  const detailId = useId();
  const device = useBatchDevice(page, readDevice, onAccessError, onDeviceMissing);
  const [attemptFilter, setAttemptFilter] = useState<{
    page: BatchWatchPage;
    kind: AttemptKind | "all";
    generation: number | null;
  } | null>(null);
  const currentAttemptFilter = attemptFilter?.page === page ? attemptFilter : null;
  if (attemptFilter && !currentAttemptFilter) setAttemptFilter(null);
  const [statusSelection, setStatusSelection] = useState<{ page: BatchWatchPage; value: StatusFilter } | null>(null);
  if (statusSelection && statusSelection.page !== page) setStatusSelection(null);
  const currentStatus = statusSelection?.page === page ? statusSelection.value : "all";
  const [timingSelection, setTimingSelection] = useState<{
    page: BatchWatchPage;
    value: ReceiptTiming | "all";
  } | null>(null);
  if (timingSelection && timingSelection.page !== page) setTimingSelection(null);
  const currentTiming = timingSelection?.page === page ? timingSelection.value : "all";
  const kind = currentAttemptFilter?.kind ?? "all";
  const generation = currentAttemptFilter?.generation ?? null;
  function changeFilter(next: WatchFilters) {
    device.close();
    onFilter(next);
  }

  const attentionDescriptionId = useId();
  const evidence = page.attempts === undefined ? undefined : attemptEvidence(page);
  if (evidence === null) return <p role="alert">설치본 시도 기록이 일치하지 않아 결과를 표시할 수 없습니다.</p>;
  const currentCounts = page.followUp === undefined ? undefined : followUpCounts(page);
  if (currentCounts === null) return <p role="alert">현재 보고 상태 기록이 일치하지 않아 결과를 표시할 수 없습니다.</p>;

  const counts = new Map<BatchWatchItem["state"], number>();
  for (const { state } of page.items) counts.set(state, (counts.get(state) ?? 0) + 1);
  const followUp = page.asOf ? page.followUp : undefined;
  const impact = followUp ? batchImpact(page) : null;
  const followUpByDevice = new Map(followUp?.map(row => [row.id, row]));
  const timingCounts = followUp ? receiptTimingCounts(page) : null;
  const timingByDevice = new Map<DeviceId, ReceiptTiming>();
  if (timingCounts && page.asOf) {
    for (const item of page.items) {
      const row = followUpByDevice.get(item.id);
      if (row) timingByDevice.set(item.id, receiptTiming(item, row, page.asOf));
    }
  }
  const builds = followUp ? page.builds : undefined;
  const versions = followUp ? page.versions : undefined;
  const selection = followUp && !builds && !versions ? recheck : undefined;
  const buildsByDevice = new Map(builds?.map(({ id, build }) => [id, build]));
  const versionsByDevice = new Map(versions?.map(row => [row.id, row]));
  const manual = evidence && page.attempts ? manualAttemptIds(page.attempts) : undefined;
  const triagedItems = filterWatchItems(
    page.items, filters.state, filters.query, filters.attentionOnly, followUpByDevice, manual,
  );
  const matchingItems = triagedItems.filter(item =>
    (currentStatus === "all" || followUpByDevice.get(item.id)?.status === currentStatus) &&
    (currentTiming === "all" || timingByDevice.get(item.id) === currentTiming)
  );
  const items = evidence ? matchingItems.filter(item =>
    (kind === "all" || evidence.get(item.id) === kind) && (generation === null || item.generation === generation)
  ) : matchingItems;
  const attemptsByDevice = new Map(page.attempts?.map(row => [row.id, row]));
  return <>
    <dl data-testid="batch-watch-summary">
      <dt>작업 ID</dt><dd><code>{page.operationId}</code></dd>
      <dt>시작 시각</dt><dd>{watchTime(page.startedAt)}</dd>
      <dt>결과 해시</dt><dd><code>{page.snapshotHash}</code></dd>
      <dt>대상</dt><dd>{page.items.length}대</dd>
      {states.map(state => <Fragment key={state}>
        <dt>{labels[state]}</dt><dd>{counts.get(state) ?? 0}대</dd>
      </Fragment>)}
    </dl>
    {page.asOf && page.attempts && <BatchAttemptSummary asOf={page.asOf} rows={page.attempts} />}
    {page.asOf && followUp && <BatchFollowUpSummary asOf={page.asOf} items={page.items} rows={followUpByDevice} />}
    {impact && <BatchImpact pairs={impact} total={page.items.length} labels={labels}
      state={filters.state} status={currentStatus} onSelect={(state, value) => {
        setStatusSelection({ page, value });
        changeFilter({ ...filters, state });
      }} />}
    {builds && <BatchBuildSummary items={page.items} rows={followUpByDevice} builds={buildsByDevice} />}
    {versions && <BatchVersionSummary rows={versions} />}
    <label>{followUp ? "원작업 보고 확인 상태" : "보고 확인 상태"}
      <select data-testid="batch-watch-filter" value={filters.state}
        onChange={event => changeFilter({ ...filters, state: event.currentTarget.value as Filter })}>
        <option value="all">전체</option>
        {states.map(state => <option key={state} value={state}>{labels[state]}</option>)}
      </select>
    </label>
    {currentCounts && <CurrentStatusFilter counts={currentCounts} value={currentStatus} onChange={value => {
      setStatusSelection({ page, value });
      changeFilter(filters);
    }} />}
    {timingCounts && <ReceiptTimingFilter counts={timingCounts} value={currentTiming} onChange={value => {
      setTimingSelection({ page, value });
      changeFilter(filters);
    }} />}
    <label>기기 ID 또는 개별 확인 작업 ID
      <input type="search" data-testid="batch-watch-search" value={filters.query}
        autoComplete="off" autoCapitalize="off" spellCheck={false}
        onChange={event => changeFilter({ ...filters, query: event.currentTarget.value })} />
    </label>
    <label className="rm-batch-watch-attention">
      <input type="checkbox" data-testid="batch-watch-attention" checked={filters.attentionOnly}
        aria-describedby={attentionDescriptionId}
        onChange={event => changeFilter({ ...filters, attentionOnly: event.currentTarget.checked })} />
      후속 점검만
    </label>
    <p id={attentionDescriptionId}>{followUp
      ? "원작업에서 제외되거나 미완료된 기기와 현재 보고 상태가 정상 외인 기기를 표시합니다."
      : "후속 점검 대상은 보고 정지, 기존 확인 진행 중, 만료, 중단, 취소 상태입니다."}
      {evidence && " 설치본 시도 결과 미확인과 세 번째 점유가 시작 전에 만료된 기기도 포함합니다. 이 기기는 수동 대조 대상이며 재실행 대상이 아닙니다."}
    </p>
    {evidence && <AttemptFilters items={page.items} evidence={evidence} kind={kind} generation={generation}
      onChange={(nextKind, nextGeneration) => {
        device.close();
        setAttemptFilter({ page, kind: nextKind, generation: nextGeneration });
      }} />}
    <button type="button" data-testid="batch-watch-clear" onClick={() => {
      setAttemptFilter(null);
      setStatusSelection(null);
      setTimingSelection(null);
      changeFilter(emptyFilters);
    }}>필터 초기화</button>
    <p role="status">
      결과 {items.length}대 / 전체 {page.items.length}대
      {items.length === 0 && " · 선택한 필터에 맞는 기기가 없습니다."}
    </p>
    {selection && page.asOf && <RecheckBar count={selection.ids.length} onCheck={selection.onCheck}
      results={selection.results} asOf={page.asOf} />}
    <ul>
      {items.map(item => {
        const followUpRow = followUpByDevice.get(item.id);
        const build = buildsByDevice.get(item.id);
        const version = versionsByDevice.get(item.id);
        const rowEvidence = evidence?.get(item.id);
        const timing = timingByDevice.get(item.id);
        return <li key={item.id} data-testid="batch-watch-row">
          {selection && canRecheck(item, followUpRow) && <RecheckChoice id={item.id}
            checked={selection.ids.includes(item.id)} onToggle={() => selection.onToggle(item.id)} />}
          <dl>
            <dt>기기 ID</dt><dd><code>{item.id}</code></dd>
            <dt>개별 확인 작업 ID</dt><dd>{item.watchId === null ? "미생성" : <code>{item.watchId}</code>}</dd>
            <dt>세대</dt><dd>{item.generation}</dd>
            {rowEvidence !== undefined && <>
              <dt>설치본 시도 근거</dt>
              <dd data-testid="batch-attempt-evidence">등록 세대 {item.generation} · {attemptLabels[rowEvidence]}</dd>
            </>}
            <dt>{followUp ? "원작업 상태" : "상태"}</dt><dd>{labels[item.state]}</dd>
            <dt>안내</dt><dd>{rowEvidence === "checking"
              ? "결과 미확인. 반복 실행을 피하고 현장 저널과 예정 순번을 대조하세요."
              : manual?.has(item.id) ? "점유 3회 한도 도달. 현장 설치본 저널과 예정 보고 순번을 수동으로 대조하세요."
              : followUpRow?.status === "outage" ? "재확인 전에 사업장 수집 경로를 점검하세요."
              : watchAdvice(item.state)}</dd>
            <dt>종료 시각</dt><dd>{item.finishedAt === null ? "—" : watchTime(item.finishedAt)}</dd>
            {timing !== undefined && <>
              <dt>미완료 종료 시각 대조</dt><dd data-testid="batch-timing-row">{timingLabels[timing]}</dd>
            </>}
            <dt>수신 순번</dt><dd>{item.sequence ?? "—"}</dd>
          </dl>
          {page.asOf && page.attempts && <BatchAttemptRow asOf={page.asOf} row={attemptsByDevice.get(item.id)} />}
          <BatchFollowUpRow row={followUpRow} />
          {followUpRow && build !== undefined && <BatchBuildRow item={item} row={followUpRow} build={build} />}
          {version && <BatchVersionRow item={item} row={version} />}
          {readDevice && <button type="button" data-testid="batch-device-read"
            aria-expanded={device.state?.id === item.id}
            aria-controls={device.state?.id === item.id ? detailId : undefined}
            onClick={() => {
              if (device.state?.id === item.id) device.close();
              else void device.query(item);
            }}>현재 보고 대조</button>}
          {readDevice && device.state?.id === item.id && <BatchDevice state={device.state}
            panelId={detailId} labels={labels} time={watchTime}
            onRefresh={() => { void device.query(item, true); }}
            onClose={device.close} />}
        </li>;
      })}
    </ul>
  </>;
}
