import { useEffect, useId, useRef, useState } from "react";
import {
  inReviewScope, prepareRolloutRetry, retryReasons, rolloutOutcomes,
} from "../../../management/rolloutReview.ts";
import type {
  RolloutReviewProjection, RolloutRetrySelection, RolloutScope,
} from "../../../management/rolloutReview.ts";
import "./rolloutReview.css";

const labels = {
  en: {
    title: "Rollout review", original: "Original targets", evaluated: "Evaluated results",
    cutoff: "Selection cutoff", asOf: "Results as of", hash: "Target hash", unbacked: "Unverified",
    waiting: "Waiting", "in-progress": "In progress", failed: "Failed", unreported: "Unreported",
    checking: "Checking", success: "Succeeded", current: "Current registration",
    replaced: "Registration replaced or removed", "scope-changed": "Registration scope changed",
    "actor-changed": "Original administrator access required",
    "registration-changed": "Original registration changed. Retry unavailable.",
    reason: "Failure reason", choose: "Choose a reason", attempt: "Attempt", generation: "Generation",
    sequence: "Report sequence", received: "Received at", review: "Review selected targets",
    confirm: "Record retry", cancel: "Cancel", history: "Retry history",
    pending: "Recording retry", recorded: "Retry recorded",
    rejected: "Retry could not be confirmed. Refresh results before selecting again.",
    "attempt-expired": "Attempt expired", "attempt-closed": "Attempt closed",
    "watch-expired": "Report window expired", "watch-cancelled": "Report check cancelled",
    "watch-interrupted": "Report check interrupted", suspended: "Reporting suspended",
    busy: "Report check already active", "attempt-checking": "Attempt needs verification",
    "receipt-mismatch": "Receipt mismatch", "receipt-unmatched": "Receipt unmatched",
    "evidence-mismatch": "Evidence mismatch",
    admissions: "Synthetic delivery history", simulated: "Simulated",
    "role-revoked": "Administrator access revoked", "device-paused": "Installation paused",
    "device-unavailable": "Installation unavailable", "target-excluded": "Target excluded",
  },
  ko: {
    title: "작업 결과 검토", original: "최초 확정 대상", evaluated: "근거 있는 결과",
    cutoff: "대상 확정 시각", asOf: "결과 기준 시각", hash: "대상 해시", unbacked: "근거 미확인",
    waiting: "대기", "in-progress": "진행 중", failed: "실패", unreported: "미보고",
    checking: "확인 중", success: "성공", current: "현재 등록",
    replaced: "등록 교체 또는 제거", "scope-changed": "등록 범위 변경",
    "actor-changed": "최초 작업을 확정한 관리자 권한 필요",
    "registration-changed": "최초 대상의 등록 변경으로 재시도할 수 없습니다.",
    reason: "실패 사유", choose: "사유 선택", attempt: "시도", generation: "등록 세대",
    sequence: "보고 순번", received: "보고 수신 시각", review: "선택 대상 검토",
    confirm: "재시도 기록", cancel: "취소", history: "재시도 이력",
    pending: "재시도 기록 중", recorded: "재시도 기록 완료",
    rejected: "재시도를 확인할 수 없습니다. 결과를 새로 불러온 뒤 다시 선택하세요.",
    "attempt-expired": "시도 기한 만료", "attempt-closed": "시도 종료",
    "watch-expired": "보고 기한 만료", "watch-cancelled": "보고 확인 취소",
    "watch-interrupted": "보고 확인 중단", suspended: "보고 정지",
    busy: "보고 확인 진행 중", "attempt-checking": "시도 확인 필요",
    "receipt-mismatch": "수신 기록 불일치", "receipt-unmatched": "일치하는 수신 기록 없음",
    "evidence-mismatch": "결과 근거 불일치",
    admissions: "합성 전달 이력", simulated: "합성 실행",
    "role-revoked": "관리자 권한 회수", "device-paused": "설치 정지",
    "device-unavailable": "설치 사용 불가", "target-excluded": "대상 제외",
  },
} as const;

type Props = {
  projection: RolloutReviewProjection;
  scope: RolloutScope | null;
  locale: keyof typeof labels;
  onConfirm: (parentId: string, request: RolloutRetrySelection, signal: AbortSignal) => Promise<void>;
  newOperationId?: () => string;
};

export function RolloutReview(props: Props) {
  const { projection, scope } = props;
  if (!inReviewScope(projection, scope)) return null;
  // A new scope or result invalidates both the draft and its pending acknowledgement.
  return <ReviewPanel key={JSON.stringify(projection)} {...props} />;
}

function ReviewPanel({ projection, scope, locale, onConfirm, newOperationId }: Props) {
  const label = labels[locale];
  const heading = useId();
  const [reason, setReason] = useState("");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmation, setConfirmation] = useState<RolloutRetrySelection | null>(null);
  const [status, setStatus] = useState<"pending" | "recorded" | "rejected" | null>(null);
  const pending = useRef<AbortController | null>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => { if (confirmation) confirmButton.current?.focus(); }, [confirmation]);
  const reasonLabel = (value: string) => Object.hasOwn(label, value)
    ? label[value as keyof typeof label] : value;
  const locked = confirmation !== null || status !== null;
  const reasons = retryReasons(projection);

  function reviewSelection() {
    const request = prepareRolloutRetry(projection, scope, newOperationId?.() ?? crypto.randomUUID(), reason, selected);
    if (request) setConfirmation(request);
  }

  async function confirm() {
    if (!confirmation || pending.current || status) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus("pending");
    try {
      await onConfirm(projection.operationId, confirmation, controller.signal);
      if (!controller.signal.aborted) setStatus("recorded");
    } catch {
      if (!controller.signal.aborted) setStatus("rejected");
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setConfirmation(null);
    }
  }

  return <section className="rm-rollout-review" aria-labelledby={heading} lang={locale} data-testid="rollout-review">
    <h2 id={heading}>{label.title}</h2>
    <p>{projection.siteId}{projection.group === null ? "" : ` · ${projection.group}`}</p>
    <p><strong>{label.original} · {projection.targetCount}</strong></p>
    <p>{label.hash} <code>{projection.snapshotHash}</code></p>
    <p>{label.cutoff} <time dateTime={projection.cutoffAt}>{projection.cutoffAt}</time></p>
    <p>{label.asOf} <time dateTime={projection.asOf}>{projection.asOf}</time></p>
    <p>{label.evaluated} · {projection.counts.total} · {label.unbacked} · {projection.unbacked}</p>
    <ul className="rm-review-counts">{rolloutOutcomes.map(outcome =>
      <li key={outcome}>{label[outcome]} · {projection.counts[outcome]}</li>)}</ul>
    {projection.block && <p role="status">{label[projection.block]}</p>}
    {!projection.block && reasons.length > 0 && <label>{label.reason}
      <select value={reason} disabled={locked} onChange={event => {
        setReason(event.currentTarget.value);
        setSelected(new Set());
      }}>
        <option value="">{label.choose}</option>
        {reasons.map(value => <option key={value} value={value}>{reasonLabel(value)}</option>)}
      </select>
    </label>}
    <ul className="rm-review-targets">{projection.targets.map(row => {
      const eligible = !projection.block && reason && row.evidenceBacked && row.outcome === "failed" &&
        row.reason === reason && row.registration === "current" && row.attempt !== null;
      return <li key={row.id} data-testid="rollout-review-target">
        <strong>{row.id}</strong> · {label.generation} {row.generation}
        <p>{label[row.registration]} · {label[row.outcome]}
          {row.reason && ` · ${reasonLabel(row.reason)}`}</p>
        {row.attempt !== null && <p>{label.attempt} {row.attempt}</p>}
        {row.sequence !== null && <p>{label.sequence} {row.sequence}</p>}
        {row.receivedAt && <p>{label.received} <time dateTime={row.receivedAt}>{row.receivedAt}</time></p>}
        {eligible && <label><input type="checkbox" aria-label={row.id} disabled={locked}
          checked={selected.has(row.id)} onChange={event => {
            const checked = event.currentTarget.checked;
            setSelected(previous => {
              const next = new Set(previous);
              if (checked) next.add(row.id);
              else next.delete(row.id);
              return next;
            });
          }} /> {row.id}</label>}
      </li>;
    })}</ul>
    {reason && <button type="button" ref={reviewButton} disabled={locked || !selected.size}
      onClick={reviewSelection}>{label.review}</button>}
    {confirmation && <fieldset data-testid="rollout-review-confirmation">
      <legend>{label.review}</legend>
      <p>{reasonLabel(confirmation.reason)}</p>
      <ul>{confirmation.targets.map(row => <li key={row.id}>{row.id} · {label.generation} {row.generation}</li>)}</ul>
      <button ref={confirmButton} type="button" disabled={status === "pending"} onClick={confirm}>{label.confirm}</button>
      <button type="button" disabled={status === "pending"} onClick={() => {
        setConfirmation(null);
        requestAnimationFrame(() => reviewButton.current?.focus());
      }}>{label.cancel}</button>
    </fieldset>}
    {status && <p role={status === "rejected" ? "alert" : "status"}>{label[status]}</p>}
    {!!projection.admissions?.length && <>
      <h3>{label.admissions}</h3>
      <ul className="rm-review-targets">{projection.admissions.map(row =>
        <li key={JSON.stringify([row.operationId, row.id])}>
          <code>{row.operationId}</code> · {row.id} · {label.generation} {row.generation}
          <p>{label[row.decision]} · <time dateTime={row.decidedAt}>{row.decidedAt}</time></p>
        </li>)}</ul>
    </>}
    {projection.retries.length > 0 && <>
      <h3>{label.history}</h3>
      <ul className="rm-review-targets">{projection.retries.map(retry => <li key={retry.operationId}>
        <code>{retry.operationId}</code> · {reasonLabel(retry.reason)} · {retry.targets.length}
        <p><time dateTime={retry.createdAt}>{retry.createdAt}</time></p>
        <ul>{retry.targets.map(row => <li key={row.id}>{row.id} · {label.generation} {row.generation}</li>)}</ul>
      </li>)}</ul>
    </>}
  </section>;
}
