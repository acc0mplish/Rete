import { useId, useLayoutEffect, useRef, useState } from "react";
import type {
  Inventory, InventoryError, ReportControl, ReportWatch, ReportWatchCommand, ReportWatchResult, ReportWatchView, ScopeRevision,
} from "./contracts.ts";
import { JournalComparison } from "./JournalComparison.tsx";
import { WatchAttempts, watchTime } from "./WatchAttempts.tsx";
import "./reportWatch.css";

const labels: Record<ReportWatch["state"], string> = {
  waiting: "대기 중",
  received: "수신 확인",
  cancelled: "취소됨",
  expired: "만료됨",
  interrupted: "중단됨",
};

type WatchState =
  | { kind: "idle" | "pending" | "stale" | "unavailable" | "unconfirmed" }
  | { kind: "ready"; watch: ReportWatch | null };

type AttemptsState =
  | { kind: "idle" | "pending" | "unavailable" | "replaced" }
  | { kind: "ready"; attempts: NonNullable<ReportWatchView["attempts"]>; asOf: string; lookup: number };

interface Props {
  readonly control: ReportControl;
  readonly inventory: Pick<Inventory, "reportWatch">;
  readonly scopeRevision: ScopeRevision;
  readonly onAccessError: (error: InventoryError) => void;
  readonly onReload: () => void;
}

export function ReportWatchPanel(props: Props) {
  const { control, scopeRevision } = props;
  return <ReportWatchContent key={JSON.stringify([control.id, control.generation, control.revision, scopeRevision])}
    {...props} />;
}

function ReportWatchContent({ control, inventory, scopeRevision, onAccessError, onReload }: Props) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<WatchState>({ kind: "idle" });
  const [attempts, setAttempts] = useState<AttemptsState>({ kind: "idle" });
  const request = useRef<AbortController | null>(null);
  const attemptsLookup = useRef(0);
  const content = useId();
  const watch = state.kind === "ready" ? state.watch : null;

  useLayoutEffect(() => () => { request.current?.abort(); }, []);

  async function query(action: ReportWatchCommand["action"] | null, includeAttempts = false) {
    if (request.current || !inventory.reportWatch || state.kind === "stale") return;
    if (includeAttempts && (!open || !watch)) return;
    let body: ReportWatchCommand | null = null;
    if (action === "start") {
      if (state.kind !== "ready" || control.suspended || watch?.state === "waiting") return;
      body = { action, operationId: crypto.randomUUID(), revision: control.revision };
    } else if (action === "cancel") {
      if (watch?.state !== "waiting" || !watch.canCancel) return;
      body = { action, operationId: watch.operationId, revision: control.revision };
    }

    const controller = new AbortController();
    request.current = controller;
    setAttempts({ kind: includeAttempts ? "pending" : "idle" });
    if (!includeAttempts) setState({ kind: "pending" });
    let result: ReportWatchResult | null = null;
    try {
      const options = { scopeRevision, signal: controller.signal };
      result = await inventory.reportWatch(control.id, body, includeAttempts ? { ...options, includeAttempts } : options);
    } catch {
      // A mutation may have reached the server before the response was lost.
    }

    const current = request.current === controller && !controller.signal.aborted;
    if (current) request.current = null;
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      if (current) setAttempts({ kind: "idle" });
      onAccessError(result.error);
      return;
    }
    if (!current) return;
    if (result?.ok) {
      const { id, generation, revision, watch: latest } = result.data;
      if (id !== control.id || generation !== control.generation || revision !== control.revision) {
        setAttempts({ kind: "idle" });
        setState({ kind: "stale" });
      } else if (includeAttempts) {
        const { attempts: rows, asOf } = result.data;
        if (!rows || !asOf) {
          setAttempts({ kind: "unavailable" });
          return;
        }
        setState({ kind: "ready", watch: latest });
        setAttempts(latest?.operationId === watch?.operationId
          ? { kind: "ready", attempts: rows, asOf, lookup: ++attemptsLookup.current } : { kind: "replaced" });
      } else {
        setState({ kind: "ready", watch: latest });
      }
    } else if (result?.error.status === 409 || result?.error.status === 404) {
      setAttempts({ kind: "idle" });
      setState({ kind: "stale" });
    } else if (includeAttempts) {
      setAttempts({ kind: "unavailable" });
    } else {
      setState({ kind: body ? "unconfirmed" : "unavailable" });
    }
  }

  return (
    <section className="rm-report-watch">
      <button type="button" data-testid="watch-toggle" aria-expanded={open} aria-controls={content}
        disabled={state.kind === "pending"} onClick={() => {
          setOpen(!open);
          if (open) {
            request.current?.abort();
            request.current = null;
            setAttempts({ kind: "idle" });
          }
          if (!open && state.kind === "idle") void query(null);
        }}>
        다음 상태 보고 확인 {open ? "접기" : "펼치기"}
      </button>
      <div id={content} className="rm-report-watch-content" hidden={!open}>
        <p>현재 등록 세대 {control.generation}</p>
        <p>15분 동안 서버에 수락되는 다음 정기 보고를 확인합니다. 기기에 보고를 요청하거나 보고 주기를 변경하지 않습니다.</p>
        {state.kind === "pending" && <p role="status">확인 중입니다.</p>}
        {state.kind === "unavailable" && <p role="alert">기록을 조회하지 못했습니다.</p>}
        {state.kind === "unconfirmed" && <p role="alert">요청 결과를 확인하지 못했습니다. 다시 조회해 주세요.</p>}
        {state.kind === "stale" && <p role="alert">기기 정보가 변경되었습니다. 상세를 갱신해 주세요.</p>}
        {state.kind === "ready" && <>
          <p data-testid="watch-state" role="status">{watch ? labels[watch.state] : "기록 없음"}</p>
          {watch && <dl>
            <dt>작업 ID</dt><dd><code>{watch.operationId}</code></dd>
            <dt>시작 시각</dt><dd>{watchTime(watch.startedAt)}</dd>
            <dt>기한</dt><dd>{watchTime(watch.expiresAt)}</dd>
            {watch.finishedAt !== null && <>
              <dt>{watch.state === "received" ? "수신 시각" : "종료 시각"}</dt>
              <dd>{watchTime(watch.finishedAt)}</dd>
            </>}
            {watch.sequence !== null && <><dt>보고 순번</dt><dd>{watch.sequence}</dd></>}
          </dl>}
        </>}
        {attempts.kind === "pending" && <p role="status">설치본 시도를 조회 중입니다.</p>}
        {attempts.kind === "unavailable" && <p role="alert">설치본 시도를 조회하지 못했습니다. 다시 조회해 주세요.</p>}
        {attempts.kind === "replaced" && <p role="status">
          보고 확인 작업이 변경되었습니다. {watch ? "현재 작업의 설치본 시도를 다시 조회해 주세요." : "다시 조회해 주세요."}
        </p>}
        {attempts.kind === "ready" && <>
          <WatchAttempts attempts={attempts.attempts} asOf={attempts.asOf} />
          {open && watch && <JournalComparison key={attempts.lookup}
            id={control.id} generation={control.generation} operationId={watch.operationId}
            attempts={attempts.attempts} />}
        </>}
        <div className="rm-report-watch-actions">
          {state.kind === "ready" && <>
            {watch && <button type="button" data-testid="watch-attempts-load" disabled={attempts.kind === "pending"}
              onClick={() => void query(null, true)}>설치본 시도 조회</button>}
            <button type="button" data-testid="watch-start"
              disabled={attempts.kind === "pending" || control.suspended || watch?.state === "waiting"}
              onClick={() => void query("start")}>확인 시작</button>
            {watch?.state === "waiting" && watch.canCancel && (
              <button type="button" data-testid="watch-cancel" disabled={attempts.kind === "pending"}
                onClick={() => void query("cancel")}>확인 취소</button>
            )}
          </>}
          {state.kind !== "idle" && <button type="button" data-testid="watch-refresh"
            disabled={state.kind === "pending" || attempts.kind === "pending"}
            onClick={state.kind === "stale" ? onReload : () => void query(null)}>
            {state.kind === "stale" ? "상세 갱신" : "다시 조회"}
          </button>}
        </div>
      </div>
    </section>
  );
}
