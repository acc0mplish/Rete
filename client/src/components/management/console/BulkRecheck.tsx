import { useEffect, useId, useRef, useState } from "react";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./bulkRecheck.css";

const MAX_TARGETS = 120;
const JOB_STATUS = ["idle", "pending", "confirmed", "failed"] as const;
type Row = { readonly id: string; readonly editVersion?: unknown };
type Watch = { operationId: string; state: string; canCancel: boolean };
type JobStatus = (typeof JOB_STATUS)[number];
type Job = { deviceId: string; generation: number; revision: string; status: JobStatus; watch: Watch | null; retryable: boolean; preflightFresh: boolean };
type Intent = "recheck" | "refresh" | "retry" | "cancel";
type Phase = "idle" | "reading" | "writing" | "job" | "blocked" | "failed" | "unverified" | "stopped";
type Note = "version" | "read" | "reply" | "write" | "unsupported" | "not-retryable" | "not-pending" | "conflict" | "access" | null;
type Target = { id: string; editVersion: string | number | null; versionKey: string | null; job: Job | null; phase: Phase; note: Note };
type Props = { rows: readonly Row[]; ko: boolean; scopeRevision?: string; onAccessError?: () => void; onStale?: () => void };
type Step = { stop: boolean; job: Job | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const normalizeEdit = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() === "" ? null : value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
};
const rawEdit = (value: unknown): string | number | null => {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
};
function parseJob(raw: unknown, deviceId: string): Job | null {
  if (!isRecord(raw) || raw.deviceId !== deviceId) return null;
  const { generation, revision, status, watch, retryable, preflightFresh } = raw;
  if (typeof generation !== "number" || !Number.isFinite(generation)) return null;
  if (typeof revision !== "string" || revision.trim() === "") return null;
  if (typeof status !== "string" || !(JOB_STATUS as readonly string[]).includes(status)) return null;
  if (typeof retryable !== "boolean" || typeof preflightFresh !== "boolean") return null;
  if (watch !== null) {
    if (!isRecord(watch)) return null;
    const op = watch.operationId, state = watch.state;
    if (typeof op !== "string" || op === "" || typeof state !== "string") return null;
    const canCancel = watch.canCancel === true;
    return { deviceId, generation, revision, status: status as JobStatus, watch: { operationId: op, state, canCancel }, retryable, preflightFresh };
  }
  return { deviceId, generation, revision, status: status as JobStatus, watch: null, retryable, preflightFresh };
}
const sameWatchIdentity = (shown: Job | null, latest: Job | null): boolean =>
  shown !== null && latest !== null &&
  shown.deviceId === latest.deviceId &&
  shown.generation === latest.generation &&
  shown.watch !== null && latest.watch !== null &&
  shown.watch.operationId === latest.watch.operationId;
const samePinnedIdentity = (pinned: Job, latest: Job): boolean =>
  pinned.deviceId === latest.deviceId &&
  pinned.generation === latest.generation &&
  (pinned.watch === null
    ? latest.watch === null
    : latest.watch !== null && latest.watch.operationId === pinned.watch.operationId);
type RecheckDecision = "start" | "retry" | "skip" | "not-retryable";
const decideRecheck = (pinned: Job, latest: Job): RecheckDecision => {
  if (pinned.status === "pending") return "skip";
  if (latest.status === "pending") return "skip";
  if (pinned.status === "failed") {
    if (pinned.retryable && pinned.watch !== null) {
      if (latest.status === "failed") return latest.retryable && latest.watch !== null ? "retry" : "not-retryable";
      return "skip";
    }
    return latest.status === "failed" && latest.retryable && latest.watch !== null ? "skip" : "not-retryable";
  }
  if (latest.status === "failed") return latest.retryable && latest.watch !== null ? "skip" : "not-retryable";
  return "start";
};
function buildTargets(rows: readonly Row[]): Target[] {
  const seen = new Set<string>(), out: Target[] = [];
  for (const row of rows) {
    if (typeof row.id !== "string" || row.id === "" || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push({ id: row.id, editVersion: rawEdit(row.editVersion), versionKey: normalizeEdit(row.editVersion), job: null, phase: "idle", note: null });
    if (out.length >= MAX_TARGETS) break;
  }
  return out;
}
type Failure = "aborted" | "stop" | "unsupported" | "version" | "conflict" | "other";
function classifyError(error: unknown): Failure {
  if (error instanceof ConsoleError) {
    if (error.status === 401 || error.status === 403 || error.code === "stale-scope" || error.code === "stale-session") return "stop";
    if (error.status === 404 || error.status === 501 || /unknown[-_]?action|unsupported|not[-_]?found|method[-_]?not[-_]?allowed|unimplemented/.test(error.code)) return "unsupported";
    if (/version/.test(error.code)) return "version";
    if (error.status === 409 || /conflict|generation|revision|stale/.test(error.code)) return "conflict";
    return "other";
  }
  if (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError") return "aborted";
  return "other";
}

type DisplayStatus = JobStatus | "cancelled";
const isCancelled = (job: Job): boolean =>
  job.status === "failed" && job.watch !== null && job.watch.state === "cancelled";
const displayStatus = (job: Job): DisplayStatus => isCancelled(job) ? "cancelled" : job.status;
const statusLabel = (job: Job, ko: boolean): string => {
  const status = displayStatus(job);
  return status === "idle" ? (ko ? "작업 없음" : "No job")
    : status === "pending" ? (ko ? "작업 대기 중" : "Job pending")
      : status === "confirmed" ? (ko ? "보고서 확인됨" : "Report confirmed")
        : status === "cancelled" ? (ko ? "작업 취소됨" : "Job cancelled")
          : (ko ? "작업 실패" : "Job failed");
};
const noteLabel = (note: Note, ko: boolean): string | null =>
  note === "version" ? (ko ? "편집 버전이 일치하지 않거나 없습니다. 선택을 새로고침하세요." : "Edit version missing or mismatched. Refresh the selection.")
    : note === "read" ? (ko ? "작업 상태를 읽지 못했습니다." : "Could not read job status.")
      : note === "reply" ? (ko ? "서버 응답이 일치하지 않아 성공으로 처리하지 않았습니다." : "Server reply was missing or mismatched; not treated as success.")
        : note === "write" ? (ko ? "결과가 확정되지 않았습니다. 상태를 새로고침하세요." : "Outcome not confirmed. Refresh status.")
          : note === "unsupported" ? (ko ? "이 서버에서는 재확인 작업을 사용할 수 없습니다." : "Recheck jobs are not available on this server.")
            : note === "not-retryable" ? (ko ? "현재 작업은 재시도할 수 없습니다." : "Current job cannot be retried.")
              : note === "not-pending" ? (ko ? "현재 작업이 대기 상태가 아닙니다." : "Current job is not pending.")
                : note === "conflict" ? (ko ? "작업 상태가 변경되었습니다. 새로고침하세요." : "Job state changed. Refresh status.")
                  : note === "access" ? (ko ? "중단됨: 접근 또는 세션이 변경되었습니다." : "Stopped: access or session changed.")
                    : null;
const phaseLabel = (target: Target, ko: boolean): string => {
  if (target.phase === "reading") return ko ? "편집 버전 확인 중…" : "Checking edit version…";
  if (target.phase === "writing") return ko ? "전송 중…" : "Sending…";
  if (target.phase === "job" && target.job) return statusLabel(target.job, ko);
  if (target.phase === "blocked") return ko ? "차단됨 — 전송 안 함" : "Blocked — not sent";
  if (target.phase === "unverified") return ko ? "확인되지 않음" : "Not confirmed";
  if (target.phase === "failed") return ko ? "실패" : "Failed";
  if (target.phase === "stopped") return ko ? "중단됨 — 전송 안 함" : "Stopped — not sent";
  return ko ? "대기" : "Waiting";
};

export function BulkRecheck({ rows, ko, scopeRevision, onAccessError, onStale }: Props) {
  const api = useConsoleApi();
  const panelId = useId();
  const [targets, setTargets] = useState<Target[]>(() => buildTargets(rows));
  const [open, setOpen] = useState(false);
  const [started, setStarted] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const runRef = useRef<{ id: number; controller: AbortController } | null>(null);
  const seqRef = useRef(0);
  const callbacksRef = useRef({ onAccessError, onStale });
  callbacksRef.current = { onAccessError, onStale };
  const count = targets.length;
  const distinct = new Set(rows.map(row => row.id).filter(id => typeof id === "string" && id !== "")).size;
  const actionable = targets.filter(target => target.versionKey !== null).length;

  useEffect(() => () => {
    seqRef.current += 1;
    const active = runRef.current;
    runRef.current = null;
    active?.controller.abort();
    setRunning(false);
    setProgress(null);
    setTargets(prev => prev.map(t => t.phase === "reading" || t.phase === "writing" ? { ...t, phase: "unverified", note: "write" } : t));
  }, [scopeRevision]);

  const patch = (id: string, next: Partial<Target>) =>
    setTargets(prev => prev.map(t => t.id === id ? { ...t, ...next } : t));
  const alive = (id: number, signal: AbortSignal) =>
    seqRef.current === id && runRef.current?.id === id && !signal.aborted;

  const fail = (target: Target, error: unknown, mode: "read" | "write"): Step => {
    const kind = classifyError(error);
    if (kind === "unsupported") {
      setUnsupported(true);
      patch(target.id, { job: null, phase: "failed", note: "unsupported" });
      return { stop: false, job: null };
    }
    if (kind === "stop") {
      const stale = error instanceof ConsoleError && (error.code === "stale-scope" || error.code === "stale-session");
      patch(target.id, { job: null, phase: "stopped", note: "access" });
      (stale ? callbacksRef.current.onStale : callbacksRef.current.onAccessError)?.();
      return { stop: true, job: null };
    }
    if (kind === "version") { patch(target.id, { job: null, phase: "blocked", note: "version" }); return { stop: false, job: null }; }
    if (kind === "conflict") { patch(target.id, { job: null, phase: "blocked", note: "conflict" }); return { stop: false, job: null }; }
    patch(target.id, mode === "write" ? { phase: "unverified", note: "write" } : { job: null, phase: "failed", note: "read" });
    return { stop: false, job: null };
  };

  const readJob = async (target: Target, id: number, signal: AbortSignal, requireVersion: boolean, expected?: Job, match: (shown: Job, latest: Job) => boolean = sameWatchIdentity): Promise<Step> => {
    patch(target.id, { job: null, phase: "reading", note: null });
    try {
      const raw = await api<unknown>("jobs.read", { deviceId: target.id }, signal);
      if (!alive(id, signal)) return { stop: true, job: null };
      const job = parseJob(raw, target.id);
      if (!job) { patch(target.id, { job: null, phase: "unverified", note: "reply" }); return { stop: false, job: null }; }
      if (expected !== undefined && !match(expected, job)) {
        patch(target.id, { job: null, phase: "blocked", note: "conflict" });
        return { stop: false, job: null };
      }
      if (requireVersion) {
        const serverKey = normalizeEdit(isRecord(raw) ? raw.editVersion : undefined);
        if (target.versionKey === null || serverKey === null || serverKey !== target.versionKey) {
          patch(target.id, { job: null, phase: "blocked", note: "version" });
          return { stop: false, job: null };
        }
      }
      patch(target.id, { job });
      return { stop: false, job };
    } catch (error) {
      if (!alive(id, signal)) return { stop: true, job: null };
      return fail(target, error, "read");
    }
  };

  const act = async (target: Target, intent: Intent, id: number, signal: AbortSignal): Promise<boolean> => {
    const explicit = intent === "cancel" || intent === "retry";
    const shown = target.job;
    if (explicit && (shown === null || shown.watch === null || shown.deviceId !== target.id)) {
      patch(target.id, { job: null, phase: "blocked", note: "conflict" });
      return false;
    }
    let pinned: Job | undefined;
    if (intent === "recheck") {
      if (target.phase !== "job" || shown === null || shown.deviceId !== target.id) return false;
      pinned = shown;
    }
    const read = await readJob(
      target,
      id,
      signal,
      true,
      explicit ? (shown ?? undefined) : pinned,
      pinned !== undefined ? samePinnedIdentity : sameWatchIdentity,
    );
    if (read.stop) return true;
    const job = read.job;
    if (!job) return false;
    if (intent === "refresh") { patch(target.id, { phase: "job", note: null }); return false; }
    let kind: "start" | "retry" | "cancel";
    if (intent === "cancel") {
      if (job.status !== "pending" || job.watch === null || job.watch.canCancel !== true) {
        patch(target.id, { phase: "job", note: "not-pending" });
        return false;
      }
      kind = "cancel";
    } else if (intent === "retry") {
      if (!(job.status === "failed" && job.watch && job.retryable)) { patch(target.id, { phase: "job", note: "not-retryable" }); return false; }
      kind = "retry";
    } else if (pinned !== undefined) {
      const decision = decideRecheck(pinned, job);
      if (decision === "skip") { patch(target.id, { phase: "job", note: null }); return false; }
      if (decision === "not-retryable") { patch(target.id, { phase: "job", note: "not-retryable" }); return false; }
      kind = decision;
    } else {
      kind = "start";
    }
    const operationId = kind === "cancel" ? (job.watch as Watch).operationId : crypto.randomUUID();
    const base = { deviceId: target.id, generation: job.generation, revision: job.revision, operationId };
    const action = kind === "start" ? "jobs.start" : kind === "retry" ? "jobs.retry" : "jobs.cancel";
    const payload: Record<string, unknown> = kind === "cancel"
      ? base
      : kind === "retry"
        ? { ...base, parentOperationId: (job.watch as Watch).operationId, editVersion: target.editVersion }
        : { ...base, editVersion: target.editVersion };
    patch(target.id, { phase: "writing", note: null });
    try {
      const raw = await api<unknown>(action, payload, signal);
      if (!alive(id, signal)) return true;
      const next = parseJob(raw, target.id);
      if (
        next === null ||
        next.generation !== job.generation ||
        next.watch === null ||
        next.watch.operationId !== operationId ||
        (kind === "cancel"
          ? next.watch.state !== "cancelled"
          : !(next.status === "pending" || next.status === "confirmed"))
      ) {
        patch(target.id, { phase: "unverified", note: "reply", job });
        return false;
      }
      patch(target.id, { job: next, phase: "job", note: null });
      return false;
    } catch (error) {
      if (!alive(id, signal)) return true;
      return fail(target, error, "write").stop;
    }
  };

  const start = (work: Array<{ target: Target; intent: Intent }>) => {
    if (runRef.current || work.length === 0) return;
    const id = ++seqRef.current;
    const controller = new AbortController();
    runRef.current = { id, controller };
    setRunning(true);
    setProgress({ done: 0, total: work.length });
    void (async () => {
      for (let i = 0; i < work.length; i++) {
        if (!alive(id, controller.signal)) break;
        const item = work[i]!;
        setProgress({ done: i, total: work.length });
        const stop = await act(item.target, item.intent, id, controller.signal);
        if (!alive(id, controller.signal)) break;
        setProgress({ done: i + 1, total: work.length });
        if (stop) {
          for (const rest of work.slice(i + 1)) patch(rest.target.id, { job: null, phase: "stopped", note: null });
          break;
        }
      }
      if (runRef.current?.id === id) { runRef.current = null; setRunning(false); setProgress(null); }
    })();
  };

  const togglePanel = () => {
    if (open) { setOpen(false); return; }
    setOpen(true);
    if (!started) start(targets.map(target => ({ target, intent: "refresh" as Intent })));
  };

  const prefetch = { confirmed: 0, pending: 0, retryableFailed: 0, otherFailed: 0, idle: 0, unverified: 0 };
  for (const target of targets) {
    if (target.phase === "job" && target.job) {
      if (target.job.status === "pending") prefetch.pending += 1;
      else if (target.job.status === "failed") {
        if (target.job.retryable && target.job.watch !== null) prefetch.retryableFailed += 1;
        else prefetch.otherFailed += 1;
      } else if (target.job.status === "confirmed") prefetch.confirmed += 1;
      else prefetch.idle += 1;
    } else if (target.phase !== "job") prefetch.unverified += 1;
  }

  const tally = { idle: 0, pending: 0, confirmed: 0, cancelled: 0, failed: 0, blocked: 0, unverified: 0, stopped: 0 };
  for (const target of targets) {
    if (target.phase === "job" && target.job) {
      const status = displayStatus(target.job);
      if (status === "cancelled") tally.cancelled += 1;
      else tally[status] += 1;
    } else if (target.phase === "blocked" || target.phase === "unverified" || target.phase === "stopped") tally[target.phase] += 1;
    else if (target.phase === "failed") tally.failed += 1;
  }
  const summary: string[] = [];
  const addSummary = (n: number, koText: string, enText: string) => { if (n > 0) summary.push(ko ? `${n}개 ${koText}` : `${n} ${enText}`); };
  addSummary(tally.confirmed, "확인됨", "confirmed");
  addSummary(tally.pending, "대기 중", "pending");
  addSummary(tally.cancelled, "취소됨", "cancelled");
  addSummary(tally.idle, "작업 없음", "no job");
  addSummary(tally.failed + tally.unverified + tally.blocked, "미확인 또는 실패", "not confirmed or failed");
  addSummary(tally.stopped, "중단됨", "stopped");

  return (
    <div className="rc-bulk-recheck" role="group" aria-label={ko ? "실제 재확인" : "Actual recheck"}>
      <button type="button" className="rc-recheck-trigger" onClick={togglePanel} aria-expanded={open} aria-controls={panelId} disabled={running || count === 0}>
        {ko ? `실제 재확인 (${count}개)` : `Run actual recheck (${count})`}
      </button>
      {open && (
        <div className="rc-recheck-panel" id={panelId} role="region" aria-label={ko ? "실제 재확인 작업" : "Actual recheck jobs"} aria-busy={running}>
          {unsupported && (
            <p className="rc-recheck-banner" role="status">
              {ko ? "이 서버에서는 재확인 작업을 사용할 수 없습니다. 기존 기능은 그대로 사용할 수 있습니다." : "Recheck jobs are not available on this server. Existing features still work."}
            </p>
          )}
          {!started ? (
            <div className="rc-recheck-confirm">
              <p>{ko
                ? `선택한 ${count}개 장치에 실제 재확인 작업을 시작합니다. 최대 120개 고유 대상이며 미리보기와는 별개입니다.`
                : `Starts real recheck jobs on ${count} selected devices (max 120 distinct). This is separate from the preview.`}</p>
              {distinct > count && <p className="rc-recheck-note">{ko ? `고유 대상 ${distinct}개 중 처음 ${count}개만 처리합니다.` : `Only the first ${count} of ${distinct} distinct targets will be processed.`}</p>}
              {actionable < count && <p className="rc-recheck-warn">{ko ? `${count - actionable}개 장치는 편집 버전이 없어 확인이 필요합니다.` : `${count - actionable} devices lack an edit version and will be checked before any action.`}</p>}
              {running ? (
                <p className="rc-recheck-note" role="status">
                  {ko ? "현재 작업 상태를 읽는 중입니다. 읽기가 끝날 때까지 확인할 수 없습니다." : "Reading current job status. Confirm is disabled until the read finishes."}
                </p>
              ) : (
                <>
                  <p className="rc-recheck-summary" role="status" aria-live="polite">
                    {ko
                      ? `사전 확인: 확인됨 ${prefetch.confirmed}개 · 대기 중 ${prefetch.pending}개 · 재시도 가능한 실패 ${prefetch.retryableFailed}개 · 기타 실패 ${prefetch.otherFailed}개 · 작업 없음 ${prefetch.idle}개${prefetch.unverified > 0 ? ` · 미확인 ${prefetch.unverified}개` : ""}`
                      : `Prefetch: ${prefetch.confirmed} confirmed · ${prefetch.pending} pending · ${prefetch.retryableFailed} failed (retryable) · ${prefetch.otherFailed} failed (not retryable) · ${prefetch.idle} no job${prefetch.unverified > 0 ? ` · ${prefetch.unverified} unverified` : ""}`}
                  </p>
                  <p className="rc-recheck-note">
                    {ko
                      ? `표시된 재시도 가능한 실패 작업 ${prefetch.retryableFailed}개는 확인 시 재시도되고, 대기 중인 작업 ${prefetch.pending}개는 건너뜁니다.`
                      : `${prefetch.retryableFailed} retryable failed job(s) shown will be retried on confirm; ${prefetch.pending} pending job(s) will be skipped.`}
                  </p>
                  {prefetch.unverified > 0 && (
                    <p className="rc-recheck-warn">
                      {ko ? `확인되지 않은 대상 ${prefetch.unverified}개는 전송하지 않습니다.` : `${prefetch.unverified} unverified target(s) will not be sent.`}
                    </p>
                  )}
                </>
              )}
              <div className="rc-recheck-actions">
                <button type="button" className="rc-recheck-primary" onClick={() => { setStarted(true); start(targets.map(target => ({ target, intent: "recheck" as Intent }))); }} disabled={running || count === 0}>
                  {ko ? `확인 후 ${count}개 실행` : `Confirm and run ${count}`}
                </button>
                <button type="button" onClick={() => setOpen(false)} disabled={running}>{ko ? "취소" : "Cancel"}</button>
              </div>
              <p className="rc-recheck-note">{ko ? "보고서 확인과 신선한 사전 점검은 별개로 표시됩니다." : "Report confirmation and preflight freshness are shown separately."}</p>
            </div>
          ) : (
            <>
              <div className="rc-recheck-summary" role="status" aria-live="polite">
                {progress
                  ? (ko ? `${progress.total}개 중 ${progress.done}개 처리 중…` : `Processing ${progress.done} of ${progress.total}…`)
                  : summary.join(" · ") || (ko ? "결과 없음" : "No results")}
              </div>
              <div className="rc-recheck-actions">
                <button type="button" onClick={() => start(targets.map(target => ({ target, intent: "refresh" as Intent })))} disabled={running}>
                  {ko ? "상태 새로고침" : "Refresh statuses"}
                </button>
              </div>
              <ul className="rc-recheck-list">
                {targets.map(target => (
                  <li key={target.id} className={`rc-recheck-item is-${target.phase}`}>
                    <span className="rc-recheck-id">{target.id}</span>
                    <span className="rc-recheck-status">{phaseLabel(target, ko)}</span>
                    {target.job && (
                      <span className="rc-recheck-preflight" data-fresh={target.job.status === "pending" ? "unknown" : target.job.preflightFresh ? "true" : "false"}>
                        {target.job.status === "pending"
                          ? (ko ? "사전 점검 대기 중 — 결과 전까지 알 수 없음" : "Preflight awaiting — unknown until result")
                          : target.job.preflightFresh ? (ko ? "사전 점검 최신" : "Preflight fresh") : (ko ? "사전 점검 오래됨 (재점검 필요)" : "Preflight stale (recheck needed)")}
                      </span>
                    )}
                    {target.note && <span className="rc-recheck-note">{noteLabel(target.note, ko)}</span>}
                    {!running && (
                      <span className="rc-recheck-item-actions">
                        {target.job && (target.phase === "job" || target.phase === "unverified") && target.job.status === "failed" && target.job.retryable && target.job.watch && (
                          <button type="button" onClick={() => start([{ target, intent: "retry" }])}>{ko ? "재시도" : "Retry"}</button>
                        )}
                        {target.job && target.job.watch !== null && target.job.watch.canCancel === true && (target.phase === "job" || target.phase === "unverified") && target.job.status === "pending" && (
                          <button type="button" onClick={() => start([{ target, intent: "cancel" }])}>{ko ? "작업 취소" : "Cancel job"}</button>
                        )}
                        <button type="button" onClick={() => start([{ target, intent: "refresh" }])}>{ko ? "새로고침" : "Refresh"}</button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
