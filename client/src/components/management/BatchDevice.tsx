import { useLayoutEffect, useRef, useState } from "react";
import { REPORT_STATE_LABELS } from "./contracts.ts";
import type {
  BatchDeviceDetail, BatchWatchItem, BatchWatchPage, DeviceId, Inventory, InventoryError, InventoryResult,
} from "./contracts.ts";
import "./batchDevice.css";

type DeviceReader = NonNullable<Inventory["getBatchDevice"]>;
type DetailState =
  | { kind: "loading" | "error"; id: DeviceId }
  | { kind: "ready"; id: DeviceId; detail: BatchDeviceDetail };

export function settleBatchDevice(
  result: InventoryResult<BatchDeviceDetail> | undefined,
  signal: AbortSignal,
  previous: BatchWatchItem,
  onAccessError: (error: InventoryError) => void,
) {
  const error = result && !result.ok ? result.error : null;
  const denied = error?.status === 401 || error?.status === 403;
  if (denied) onAccessError(error);
  if (signal.aborted) return { kind: "ignored" } as const;
  if (denied) return { kind: "denied" } as const;
  if (error?.status === 404) return { kind: "missing" } as const;
  if (result?.ok) {
    const { item } = result.data;
    if (previous.state === "waiting" || (item.state === previous.state &&
        item.finishedAt === previous.finishedAt && item.sequence === previous.sequence)) {
      return { kind: "ready", detail: result.data } as const;
    }
  }
  return { kind: "error" } as const;
}

export function useBatchDevice(
  page: BatchWatchPage,
  read: DeviceReader | undefined,
  onAccessError: ((error: InventoryError) => void) | undefined,
  onMissing: (() => void) | undefined,
) {
  const [state, setState] = useState<DetailState | null>(null);
  const active = useRef<AbortController | null>(null);
  const latest = useRef<BatchWatchItem | null>(null);

  function close() {
    active.current?.abort();
    active.current = null;
    latest.current = null;
    setState(null);
  }

  useLayoutEffect(() => {
    setState(null);
    return () => {
      active.current?.abort();
      active.current = null;
      latest.current = null;
    };
  }, [page, read, onAccessError]);

  async function query(item: BatchWatchItem, refresh = false) {
    if (!read || !onAccessError || !onMissing) return;
    if (!refresh) latest.current = null;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const previous = latest.current ?? item;
    setState({ kind: "loading", id: item.id });

    let result: InventoryResult<BatchDeviceDetail> | undefined;
    try {
      result = await read(page, item.id, { scopeRevision: page.scopeRevision, signal: controller.signal });
    } catch {
      // A cancelled request can reject without an inventory result.
    }
    const outcome = settleBatchDevice(result, controller.signal, previous, onAccessError);
    if (active.current !== controller) return;
    active.current = null;

    switch (outcome.kind) {
      case "ignored": return;
      case "missing":
        close();
        onMissing();
        return;
      case "denied":
        close();
        return;
      case "ready":
        latest.current = outcome.detail.item;
        setState({ ...outcome, id: item.id });
        return;
      case "error":
        setState({ kind: "error", id: item.id });
    }
  }

  return { state, close, query };
}

const reportLabels = {
  ...REPORT_STATE_LABELS,
  suspended: "보고 정지",
  outage: "수집 장애",
} satisfies Record<BatchDeviceDetail["status"], string>;

export function BatchDeviceEvidence({ detail, labels, time }: {
  readonly detail: BatchDeviceDetail;
  readonly labels: Readonly<Record<BatchWatchItem["state"], string>>;
  readonly time: (value: string) => React.ReactNode;
}) {
  const { item, status, lastReportAt, lastSequence } = detail;
  let additional = "비교 불가";
  if (item.state === "received" && item.sequence !== null && lastSequence !== null) {
    additional = lastSequence > item.sequence ? "추가 보고 있음" : "추가 보고 없음";
  }
  const historical = status === "suspended" || status === "outage";
  return <dl>
    <dt>최신 작업 상태</dt><dd>{labels[item.state]}</dd>
    <dt>작업 종료 시각</dt><dd>{item.finishedAt === null ? "—" : time(item.finishedAt)}</dd>
    <dt>작업 수신 순번</dt><dd>{item.sequence ?? "—"}</dd>
    <dt>조회 시각</dt><dd>{time(detail.asOf)}</dd>
    <dt>보고 상태</dt><dd>{reportLabels[status]}</dd>
    <dt>{historical ? "과거" : "마지막"} 수신 순번</dt><dd>{lastSequence ?? "—"}</dd>
    <dt>{historical ? "과거" : "마지막"} 수신 시각</dt><dd>{lastReportAt === null ? "—" : time(lastReportAt)}</dd>
    <dt>작업 수신 이후</dt><dd>{additional}</dd>
  </dl>;
}

export function BatchDevice({ state, panelId, labels, time, onRefresh, onClose }: {
  readonly state: DetailState;
  readonly panelId: string;
  readonly labels: Readonly<Record<BatchWatchItem["state"], string>>;
  readonly time: (value: string) => React.ReactNode;
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}) {
  return <section id={panelId} className="rm-batch-device" data-testid="batch-device-detail"
    aria-label="현재 보고 대조">
    <p><strong>현재 보고 대조</strong></p>
    {state.kind === "loading" && <p role="status">현재 보고 조회 중입니다.</p>}
    {state.kind === "error" && <p role="alert">현재 보고를 조회하지 못했습니다. 다시 조회하세요.</p>}
    {state.kind === "ready" && <BatchDeviceEvidence detail={state.detail} labels={labels} time={time} />}
    <div className="rm-batch-device-actions">
      <button type="button" data-testid="batch-device-refresh" onClick={onRefresh}>현재 보고 다시 조회</button>
      <button type="button" data-testid="batch-device-close" onClick={onClose}>상세 접기</button>
    </div>
  </section>;
}
