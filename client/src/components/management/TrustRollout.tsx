import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Inventory, InventoryError, LiveInventoryRequest, LoadState, ManagementSession, ScopeRevision } from "./contracts.ts";
import type { TrustRolloutPage, TrustRolloutStatus } from "./trustRolloutTypes.ts";
import { TrustRolloutFilters, TrustRolloutResults } from "./TrustRolloutRows.tsx";
import { TrustRolloutDevice } from "./TrustRolloutDevice.tsx";
import { rolloutLifetimeMs } from './trustRolloutExpiry.ts';
import { compareTrustReports, type TrustReportComparison } from './trustReportComparison.ts';
import { TrustReportDelta } from './TrustReportDelta.tsx';
import "./trustRollout.css";

const PAGE_SIZE = 20;
const CHANGED = "교체 기준 번호가 바뀌었습니다. 전체 첫 페이지를 다시 조회해 주세요.";
const PAGE_EXPIRED = "조회 범위가 바뀌었습니다. 전체 첫 페이지를 다시 조회해 주세요.";
const SNAPSHOT_EXPIRED = "조회 유효 시간이 지났습니다. 전체 첫 페이지를 다시 조회해 주세요.";
const SCOPE_CHANGED = "권한 범위가 바뀌었거나 조회 권한이 없습니다.";
const FAILED = "조직 신뢰 교체 정보를 불러오지 못했습니다. 다시 시도해 주세요.";

type Read = NonNullable<Inventory<LiveInventoryRequest>["getTrustRollout"]>;
type PanelProps = {
  read: Read;
  scopeRevision: ScopeRevision;
  checking: boolean;
  onAccessError: (error: InventoryError) => void;
};

export function OrganizationTrustRollout({
  inventory, account, sessionKey, sessionRevision, liveSession, checking, onAccessError,
}: Pick<PanelProps, "checking" | "onAccessError"> & {
  inventory: Inventory<LiveInventoryRequest>;
  account: ManagementSession;
  sessionKey: string | null;
  sessionRevision?: string;
  liveSession?: LoadState<ManagementSession>;
}) {
  // The live wrapper withholds the separate revision prop during background revalidation.
  const retainedRevision = liveSession?.kind === "ready" && "sessionRevision" in liveSession &&
    typeof liveSession.sessionRevision === "string" ? liveSession.sessionRevision : undefined;
  const read = inventory.getTrustRollout;
  if (!read || sessionKey === null || !account.permissions.organization || account.principal.role !== "admin") return null;
  return <TrustRollout key={JSON.stringify([sessionKey, sessionRevision ?? retainedRevision, account.scopeRevision])}
    read={read} scopeRevision={account.scopeRevision} checking={checking} onAccessError={onAccessError} />;
}

type ReadyPage = { page: TrustRolloutPage; remaining: () => number };

type PanelState =
  | { kind: "closed" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | ({ kind: "ready"; comparison: TrustReportComparison | null } & ReadyPage);

function TrustRollout({ read, scopeRevision, checking, onAccessError }: PanelProps) {
  const panelId = useId();
  const [state, setState] = useState<PanelState>({ kind: "closed" });
  const [status, setStatus] = useState<TrustRolloutStatus>();
  const [device, setDevice] = useState<string>();
  const [deviceDraft, setDeviceDraft] = useState("");
  // Retire the view without aborting transport. Access failures belong to the shell.
  const request = useRef<AbortSignal | null>(null);
  const revision = useRef<number | null | undefined>(undefined);
  const stopExpiry = useRef<(() => void) | null>(null);
  const stopComparison = useRef<(() => void) | null>(null);

  function stopWatches() {
    stopExpiry.current?.();
    stopExpiry.current = null;
    stopComparison.current?.();
    stopComparison.current = null;
  }

  useLayoutEffect(() => {
    revision.current = undefined;
    setDevice(undefined);
    setDeviceDraft("");
    setState(previous => previous.kind === "loading" || previous.kind === "ready"
      ? { kind: "error", message: FAILED } : previous);
    return () => {
      request.current = null;
      stopWatches();
    };
  }, [read, scopeRevision]);

  useLayoutEffect(() => {
    if (!checking || !request.current) return;
    request.current = null;
    setDevice(undefined);
    setDeviceDraft("");
    setState({ kind: "error", message: "세션 확인으로 조회가 중단되었습니다. 첫 페이지를 다시 조회해 주세요." });
  }, [checking]);

  function clearDevice() {
    setDevice(undefined);
    setDeviceDraft("");
  }

  async function load(
    offset: number, selected?: TrustRolloutStatus, continuing = offset !== 0,
    selectedDevice?: string, previous?: ReadyPage,
  ) {
    if (checking) return;
    stopWatches();
    const signal = new AbortController().signal;
    request.current = signal;
    const current = () => request.current === signal;
    const restart = (message: string) => {
      revision.current = undefined;
      setStatus(undefined);
      clearDevice();
      setState({ kind: "error", message });
    };
    setStatus(selected);
    setDevice(selectedDevice);
    setState({ kind: "loading" });
    try {
      const startedAt = Date.now();
      const startedMonotonic = performance.now();
      const result = await read(offset, {
        scopeRevision, signal, ...(selected === undefined ? {} : { status: selected }),
        ...(selectedDevice === undefined ? {} : { device: selectedDevice }),
      });
      if (!result.ok && (result.error.status === 401 || result.error.status === 403)) {
        onAccessError(result.error);
      }
      if (!current()) return;
      if (!result.ok) {
        const { error } = result;
        if (offset !== 0 && error.status === 400 && error.code === "invalid-query") {
          restart(PAGE_EXPIRED);
          return;
        }
        const scopeChanged = error.status === 403 || error.code === "cursor-expired";
        if (scopeChanged || error.status === 401) clearDevice();
        if (scopeChanged) revision.current = undefined;
        setState({ kind: "error", message: scopeChanged ? SCOPE_CHANGED : FAILED });
        return;
      }

      const page = result.data;
      if (page.scopeRevision !== scopeRevision) {
        revision.current = undefined;
        clearDevice();
        setState({ kind: "error", message: SCOPE_CHANGED });
        return;
      }
      if (!matchesRequest(page, offset, selected, selectedDevice)) {
        setState({ kind: "error", message: FAILED });
        return;
      }
      const remaining = remainingTime(rolloutLifetimeMs(page), startedAt, startedMonotonic);
      const delay = remaining();
      if (!(delay > 0)) {
        restart(SNAPSHOT_EXPIRED);
        return;
      }
      if ((continuing || selected !== undefined || selectedDevice !== undefined) &&
          revision.current !== undefined && revision.current !== page.revision) {
        restart(CHANGED);
        return;
      }
      const previousDelay = previous?.remaining() ?? 0;
      const comparison = previous && previousDelay > 0
        ? compareTrustReports(previous.page, page) : null;
      revision.current = page.revision;
      stopExpiry.current = watchExpiry(remaining, delay, () => {
        stopWatches();
        restart(SNAPSHOT_EXPIRED);
      });
      if (previous && comparison !== null) {
        stopComparison.current = watchExpiry(previous.remaining, previousDelay, () => {
          stopComparison.current = null;
          setState(latest => latest.kind === "ready" && latest.remaining === remaining
            ? { ...latest, comparison: null } : latest);
        });
      }
      setState({ kind: "ready", page, remaining, comparison });
    } catch {
      if (current()) setState({ kind: "error", message: FAILED });
    } finally {
      if (current()) request.current = null;
    }
  }

  const open = state.kind !== "closed";
  function toggle() {
    if (!open) {
      void load(0);
      return;
    }
    request.current = null;
    stopWatches();
    revision.current = undefined;
    setStatus(undefined);
    clearDevice();
    setState({ kind: "closed" });
  }

  const page = state.kind === "ready" ? state.page : null;
  const offset = page?.offset ?? 0;
  const matched = page?.matched ?? page?.total ?? 0;
  const busy = state.kind === "loading" || checking;

  function refresh() {
    const previous = state.kind === "ready" && device !== undefined &&
      state.page.device === device && state.remaining() > 0
      ? { page: state.page, remaining: state.remaining } : undefined;
    void load(offset, status, offset !== 0, device, previous);
  }

  return (
    <section className="mgmt-trust-rollout org-card">
      <h2 className="org-card__title">
        <button type="button" className="org-button" data-testid="trust-rollout-toggle"
          aria-expanded={open} aria-controls={panelId} disabled={checking} onClick={toggle}>
          조직 신뢰 교체 점검
        </button>
      </h2>
      <div id={panelId} hidden={!open} data-testid={open ? "trust-rollout" : undefined}>
        {open && <>
          <p>중계 지문은 중계 연결 대상을 식별하고, 조직 등록 키는 기기가 신뢰할 조직을 식별합니다.</p>
          <p>표본 생성 시각과 서버 수신 시각은 다릅니다. 보고가 오래됐는지는 서버 수신 시각을 180초 기준으로 비교합니다.</p>
          <p>상태별 기기 수는 응답 기준 시각에 전체 기기를 집계한 값이며, 조회 유효 시간이 지나면 결과와 함께 숨겨집니다.</p>
          <p>키 일치 보고만으로 서명 검증, 독립 승인, 기존 키 폐기 또는 세션 종료를 확인할 수 없습니다.
            조회 결과로 기존 키를 폐기할 수 없습니다.</p>
          <button type="button" className="org-button" data-testid="trust-rollout-refresh"
            disabled={busy} onClick={refresh}>
            {state.kind === "error" ? "다시 시도" : "새로고침"}
          </button>
          <TrustRolloutDevice draft={deviceDraft} device={device} disabled={checking}
            onChange={setDeviceDraft} onSearch={id => void load(0, undefined, false, id)} />
          <TrustRolloutFilters counts={page?.counts} selected={status} deviceSelected={device !== undefined} disabled={checking}
            onSelect={selected => void load(0, selected)} />
          {state.kind === "loading" && <p role="status">조직 신뢰 교체 정보를 불러오는 중입니다.</p>}
          {state.kind === "error" && <p role="alert">{state.message}</p>}
          {page && <TrustRolloutResults page={page} />}
          {state.kind === "ready" && state.comparison !== null && <TrustReportDelta comparison={state.comparison} />}
          {page && device === undefined && matched > 0 && <nav aria-label="조직 신뢰 교체 점검 페이지">
            <button type="button" className="org-button" data-testid="trust-rollout-prev"
              disabled={busy || offset === 0} onClick={() => void load(offset - PAGE_SIZE, status, true)}>이전</button>
            <button type="button" className="org-button" data-testid="trust-rollout-next"
              disabled={busy || offset + page.items.length >= matched}
              onClick={() => void load(offset + PAGE_SIZE, status)}>다음</button>
          </nav>}
        </>}
      </div>
    </section>
  );
}

function remainingTime(lifetime: number, startedAt: number, startedMonotonic: number) {
  return () => lifetime - Math.max(
    performance.now() - startedMonotonic, Date.now() - startedAt,
  );
}

function watchExpiry(remaining: () => number, delay: number, expire: () => void) {
  let active = true;
  let timer = window.setTimeout(recheck, Math.ceil(delay));

  function stop() {
    if (!active) return;
    active = false;
    window.clearTimeout(timer);
    window.removeEventListener("focus", recheck);
    window.removeEventListener("pageshow", recheck);
    document.removeEventListener("visibilitychange", recheck);
  }

  function recheck() {
    if (!active) return;
    const nextDelay = remaining();
    if (nextDelay <= 0) {
      stop();
      expire();
      return;
    }
    window.clearTimeout(timer);
    timer = window.setTimeout(recheck, Math.ceil(nextDelay));
  }

  window.addEventListener("focus", recheck);
  window.addEventListener("pageshow", recheck);
  document.addEventListener("visibilitychange", recheck);
  return stop;
}

function matchesRequest(page: TrustRolloutPage, offset: number, status?: TrustRolloutStatus, device?: string) {
  if (page.offset !== offset || page.status !== status || page.device !== device) return false;
  if (page.revision === null ? page.total !== 0
    : !Number.isSafeInteger(page.revision) || page.revision <= 0) return false;
  if (device !== undefined) {
    const { matched, items } = page;
    return offset === 0 && status === undefined && (matched === 0 || matched === 1) &&
      matched <= page.total && items.length === matched && items.every(row => row.id === device);
  }
  if (status === undefined) return page.matched === undefined;
  const matched = page.matched;
  return matched !== undefined && Number.isSafeInteger(matched) &&
    matched >= 0 && matched <= page.total && matched === page.counts[status] &&
    (matched === 0 ? offset === 0 : offset < matched) &&
    page.items.length === Math.min(PAGE_SIZE, matched - offset) &&
    page.items.every(row => row.status === status);
}
