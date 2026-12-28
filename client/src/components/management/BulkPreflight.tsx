import { useLayoutEffect, useRef, useState } from "react";
import { OS_LABELS } from "./contracts.ts";
import type {
  BulkPreflightPage, BulkPreflightRequest, BulkPreflightResult, BulkPreflightStatus,
  DeviceRow, Inventory, InventoryError, ScopeRevision,
} from "./contracts.ts";
import { PlatformChecks } from "./PlatformChecks.tsx";
import { PlatformSignalFilter, SIGNAL_LABELS } from "./PlatformSignalFilter.tsx";
import { platformSignalsFor, type PlatformSignal } from "./platformSignals.ts";
import { RolloutPreview } from "./RolloutPreview.tsx";
import type { RolloutRecheckAccess } from "./RolloutRecheck.tsx";
import { checkReasons, filterPreflight, type CheckReason } from "./preflightTriage.ts";
import { actionLabels, PreflightActions } from "./PreflightActions.tsx";
import { preflightAction, type PreflightAction } from "./preflightActions.ts";
import {
  matchesPreflightVersion, PreflightTime, PreflightVersionFilters, PreflightVersionRow,
  type VersionSourceFilter, type VersionStateFilter,
} from "./PreflightVersions.tsx";
import "./bulkPreflight.css";

const MAX_TARGETS = 120;
const STATUS_LABELS = {
  suspended: "보고 정지",
  outage: "수집 장애",
  never: "미보고",
  stale: "보고 지연",
  missing: "점검 누락",
  insufficient: "공간 부족",
  unknown: "공간 미확인",
  enough: "공간 충족",
} satisfies Record<BulkPreflightStatus, string>;

const NEXT_STEPS: Partial<Record<BulkPreflightStatus, string>> = {
  suspended: "관리자에게 보고 정지 사유와 재개 가능 여부를 확인하세요.",
  outage: "사업장 수집 장애가 해결된 뒤 최근 보고를 확인하세요.",
  never: "현장에서 설치본의 등록 상태와 첫 보고 여부를 확인하세요.",
  stale: "현장 기기의 네트워크와 시스템 시각을 확인하고 최신 보고를 기다리세요.",
  missing: "현장에서 현재 등록 세대의 보고 도구가 설치 전 점검을 수집하는지 확인하세요.",
};

export function bulkPreflightTargets(rows: readonly Pick<DeviceRow, "id" | "editVersion">[]): BulkPreflightRequest["targets"] | null {
  if (rows.length < 1 || rows.length > MAX_TARGETS) return null;
  const seen = new Set<string>();
  const targets = [];
  for (const { id, editVersion } of rows) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || seen.has(id) ||
      typeof editVersion !== "string" || !/^[0-9a-f]{64}$/.test(editVersion)) return null;
    seen.add(id);
    targets.push({ id, editVersion });
  }
  return targets;
}

export function matchesBulkPreflight(
  page: BulkPreflightPage, scopeRevision: ScopeRevision, targets: BulkPreflightRequest["targets"],
  includeVersionEvidence = false,
): boolean {
  return page.scopeRevision === scopeRevision && page.items.length === targets.length &&
    targets.every(({ id }, index) => page.items[index]?.id === id &&
      (page.items[index].versionEvidence != null) === includeVersionEvidence);
}

type Filter = "all" | BulkPreflightStatus;
const statuses = Object.keys(STATUS_LABELS) as BulkPreflightStatus[];
const REASON_LABELS = {
  evidence: "점검 근거 없음",
  space: "설치 공간 부족",
  windows: "윈도우 서비스·트레이·세션 문제",
  macos: "맥 화면·입력 권한 조치",
  linux: "리눅스 세션·캡처·입력 조치",
  unknown: "진단 미확인",
} satisfies Record<CheckReason, string>;
const reasons = Object.keys(REASON_LABELS) as CheckReason[];
type ReasonFilter = "all" | CheckReason;

export function BulkPreflightResults({ page, recheck }: { page: BulkPreflightPage; recheck?: RolloutRecheckAccess }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [reason, setReason] = useState<ReasonFilter>("all");
  const [action, setAction] = useState<PreflightAction | "all">("all");
  const [signal, setSignal] = useState<PlatformSignal | "all">("all");
  const [query, setQuery] = useState("");
  const [versionState, setVersionState] = useState<VersionStateFilter>("all");
  const [versionSource, setVersionSource] = useState<VersionSourceFilter>("all");
  const hasVersionEvidence = page.items.length > 0 && page.items.every(item => item.versionEvidence != null);
  const counts = new Map<BulkPreflightStatus, number>();
  const reasonCounts = new Map<CheckReason, number>();
  for (const item of page.items) {
    counts.set(item.status, (counts.get(item.status) ?? 0) + 1);
    for (const itemReason of checkReasons(item)) {
      reasonCounts.set(itemReason, (reasonCounts.get(itemReason) ?? 0) + 1);
    }
  }
  const visible = filterPreflight(page.items, filter, reason, query)
    .filter(item => matchesPreflightVersion(item, versionState, versionSource) &&
      (action === "all" || preflightAction(item) === action))
    .map(item => ({ item, signals: platformSignalsFor(item) }))
    .filter(({ signals }) => signal === "all" || signals.includes(signal));

  function resetFilters() {
    setFilter("all");
    setReason("all");
    setAction("all");
    setSignal("all");
    setQuery("");
    setVersionState("all");
    setVersionSource("all");
  }

  return <>
    <div data-testid="bulk-preflight-summary" role="status">
      <p>전체 {page.items.length}대 · {statuses.map(status => `${STATUS_LABELS[status]} ${counts.get(status) ?? 0}대`).join(" · ")}</p>
      <p>기준 시각 <PreflightTime value={page.asOf} localized={hasVersionEvidence} /></p>
      <p>현장 조치 이유별 대수 (전체 결과 기준, 중복 집계) · {reasons.map(key => `${REASON_LABELS[key]} ${reasonCounts.get(key) ?? 0}대`).join(" · ")}</p>
    </div>
    <PreflightActions items={page.items} value={action} onChange={setAction} />
    <p>공간 충족은 설치 공간 기준만 충족한 상태입니다. 배포 적합성과 실제 접속 가능 여부는 별도로 확인하세요.</p>
    {hasVersionEvidence && <RolloutPreview page={page} recheck={recheck} />}
    <label>점검 상태 필터
      <select data-testid="bulk-preflight-filter" value={filter} onChange={event => setFilter(event.target.value as Filter)}>
        <option value="all">전체</option>
        {statuses.map(status => <option key={status} value={status}>{STATUS_LABELS[status]}</option>)}
      </select>
    </label>
    <label>현장 조치 이유 필터
      <select data-testid="bulk-preflight-reason" value={reason} onChange={event => setReason(event.target.value as ReasonFilter)}>
        <option value="all">전체</option>
        {reasons.map(key => <option key={key} value={key}>{REASON_LABELS[key]}</option>)}
      </select>
    </label>
    <PlatformSignalFilter items={page.items} value={signal} onChange={setSignal} />
    <label>기기 ID 검색
      <input type="search" data-testid="bulk-preflight-query" value={query} onChange={event => setQuery(event.target.value)} />
    </label>
    {hasVersionEvidence && <PreflightVersionFilters items={page.items} state={versionState} source={versionSource}
      onState={setVersionState} onSource={setVersionSource} />}
    <button type="button" data-testid="bulk-preflight-reset" onClick={resetFilters}>전체 조건 초기화</button>
    <p aria-live="polite">필터 결과 {visible.length}대{visible.length === 0 && " · 조건에 맞는 기기가 없습니다."}</p>
    <ul>
      {visible.map(({ item, signals }) => <li key={item.id} data-testid="bulk-preflight-row">
        <dl>
          <dt>기기 ID</dt><dd>{item.id}</dd>
          <dt>등록 세대</dt><dd>{item.generation}</dd>
          <dt>운영체제</dt><dd>{OS_LABELS[item.os]}</dd>
          <dt>상태</dt><dd>{STATUS_LABELS[item.status]}</dd>
          <dt>후속 조치</dt><dd data-testid="bulk-preflight-row-action">{actionLabels[preflightAction(item)]}</dd>
          <dt>현장 조치 이유</dt><dd data-testid="bulk-preflight-reasons">
            {checkReasons(item).map(key => REASON_LABELS[key]).join(" · ") || "해당 없음"}
          </dd>
          {signals.length > 0 && <>
            <dt>플랫폼 점검 항목</dt><dd data-testid="bulk-preflight-row-signals">
              {signals.map(key => SIGNAL_LABELS[key]).join(" · ")}
            </dd>
          </>}
        </dl>
        {item.versionEvidence && <PreflightVersionRow evidence={item.versionEvidence} status={item.status} />}
        <details>
          <summary data-testid="bulk-preflight-details">점검 상세</summary>
          {item.preflight
            ? <PlatformChecks os={item.os} preflight={item.preflight} historical={false}
              receivedAt={<PreflightTime value={item.preflight.receivedAt} localized={hasVersionEvidence} />} />
            : <p>{NEXT_STEPS[item.status]}</p>}
        </details>
      </li>)}
    </ul>
  </>;
}

type State =
  | { kind: "idle" | "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; page: BulkPreflightPage; targets: BulkPreflightRequest["targets"] };

export function BulkPreflight({ rows, inventory, scopeRevision, onAccessError, onStale }: {
  rows: readonly DeviceRow[];
  inventory: Pick<Inventory, "previewPreflight">;
  scopeRevision: ScopeRevision;
  onAccessError: (error: InventoryError) => void;
  onStale: () => void;
}) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [includeVersionEvidence, setIncludeVersionEvidence] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const targets = bulkPreflightTargets(rows);
  const selection = JSON.stringify(targets);

  useLayoutEffect(() => {
    setState({ kind: "idle" });
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [inventory, scopeRevision, selection, onAccessError]);

  async function run() {
    if (!targets || !inventory.previewPreflight || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState({ kind: "loading" });
    let result: BulkPreflightResult;
    try {
      result = await inventory.previewPreflight({ targets }, {
        scopeRevision, signal: controller.signal,
        ...(includeVersionEvidence ? { includeVersionEvidence: true } : {}),
      });
    } catch {
      result = { ok: false, error: { status: 503, code: "unavailable" } };
    }

    if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
    }
    if (pending.current !== controller) return;
    pending.current = null;
    if (result.ok && matchesBulkPreflight(result.data, scopeRevision, targets, includeVersionEvidence)) {
      setState({ kind: "ready", page: result.data, targets });
    } else if (result.ok || result.error.status === 409 || result.error.status === 404) {
      setState({ kind: "idle" });
      onStale();
    } else {
      setState({ kind: "error", message: result.error.status === 400
        ? "선택한 기기 정보를 다시 조회한 뒤 선택해 주세요."
        : "설치 전 점검을 조회하지 못했습니다. 다시 조회하거나 기기를 다시 선택해 주세요." });
    }
  }

  if (rows.length === 0) return null;
  return <section className="rm-bulk-preflight" aria-label="선택한 기기 설치 전 점검">
    <div className="rm-preflight-actions">
      <button type="button" data-testid="bulk-preflight-run" disabled={!targets || state.kind === "loading"}
        onClick={() => void run()}>설치 전 점검 조회</button>
      <label className="rm-preflight-version-toggle">
        <input type="checkbox" data-testid="bulk-preflight-versions" checked={includeVersionEvidence}
          disabled={state.kind === "loading"} onChange={event => {
            if (pending.current) return;
            setIncludeVersionEvidence(event.target.checked);
            setState({ kind: "idle" });
          }} />
        보고 버전과 목표 대조
      </label>
    </div>
    {!targets && <p>{rows.length > MAX_TARGETS
      ? `설치 전 점검은 최대 ${MAX_TARGETS}대까지 조회할 수 있습니다.`
      : "선택한 기기 정보를 다시 조회한 뒤 선택해 주세요."}</p>}
    {state.kind === "loading" && <p role="status">설치 전 점검을 조회하는 중입니다.</p>}
    {state.kind === "error" && <p role="alert">{state.message}</p>}
    {state.kind === "ready" && <BulkPreflightResults page={state.page} recheck={{
      inventory, targets: state.targets, onAccessError,
      onStale: () => {
        setState({ kind: "idle" });
        onStale();
      },
    }} />}
  </section>;
}
