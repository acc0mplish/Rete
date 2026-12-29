import { useContext, useEffect, useId, useState } from "react";
import { EnrollmentIssueSession } from "./EnrollmentIssueSession.ts";
import { EnrollmentProofPanel } from "./EnrollmentProofPanel.tsx";
import { enrollmentFingerprint } from "./enrollmentFingerprint.ts";
import { enrollmentRecovery } from "./enrollmentRecovery.ts";
import type {
  EnrollmentReview, EnrollmentReviewCommand, InventoryError, ManagementSession, OnboardingItem,
} from "./contracts.ts";
import { enrollmentReviewCommand, staleEnrollmentSessionMessage, useEnrollmentReview } from "./useOnboardingQueue.ts";
import type { OnboardingReader } from "./useOnboardingQueue.ts";
import "./enrollmentReview.css";

const stateLabels: Record<EnrollmentReview["state"], string> = {
  pending: "사전 승인 대기",
  approved: "사전 승인됨",
  revoked: "철회됨",
};

const fingerprintFeedback: Record<ReturnType<typeof enrollmentFingerprint>, string> = {
  empty: "별도 경로에서 지문을 확인한 뒤 입력해 주세요.",
  invalid: "지문은 소문자 16진수 64자리여야 합니다.",
  different: "지문이 일치하지 않습니다. 별도 경로에서 다시 확인해 주세요.",
  match: "지문이 일치합니다. 적용하려면 직접 사전 승인 버튼을 눌러 주세요.",
};

const errors = {
  missing: "이 자산에 사전 승인 후보가 없습니다. 설치 예정 목록에서 대상 자산을 확인해 주세요.",
  unavailable: "사전 승인 기록을 조회하지 못했습니다. 연결을 확인한 뒤 다시 조회해 주세요.",
  unconfirmed: "변경 결과를 확인하지 못했습니다. 다시 전송하지 말고 먼저 다시 조회해 주세요.",
  mismatch: "응답의 조직, 사업장 또는 자산 정보를 확인할 수 없습니다.",
  "stale-session": staleEnrollmentSessionMessage,
  stale: "사전 승인 정보가 변경되었습니다. 다시 조회해 주세요.",
  invalid: "사전 승인 요청이 거부되었습니다. 다시 조회한 뒤 현재 상태와 지문을 확인해 주세요.",
  denied: "사전 승인 기록에 접근할 권한이 없습니다.",
};

function ReviewActions({ review, submit, canWrite }: {
  readonly review: EnrollmentReview;
  readonly canWrite: boolean;
  readonly submit: (command: EnrollmentReviewCommand) => void;
}) {
  const [input, setInput] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const feedbackId = useId();
  const fingerprint = enrollmentFingerprint(input, review.spkiSha256);
  const approval = enrollmentReviewCommand(review, "approve", input, false);
  const revocation = enrollmentReviewCommand(review, "revoke", "", confirmed);

  if (review.state === "pending") return <>
    <label>
      별도 경로로 확인한 SHA-256 지문 (소문자 64자)
      <input type="text" data-testid="enrollment-input" value={input}
        autoComplete="off" autoCapitalize="none" spellCheck={false}
        aria-describedby={feedbackId} aria-invalid={fingerprint === "invalid" || fingerprint === "different"}
        onChange={event => setInput(event.currentTarget.value)} />
    </label>
    <p id={feedbackId} role="status" data-testid="enrollment-fingerprint-feedback">
      {fingerprintFeedback[fingerprint]}
    </p>
    <button className="org-button" type="button" data-testid="enrollment-approve"
      disabled={!canWrite || !approval} onClick={() => { if (approval) submit(approval); }}>
      사전 승인
    </button>
  </>;

  if (review.state === "revoked") return <p>이 조직에서 철회한 지문은 다시 승인할 수 없습니다.</p>;
  return confirmed ? <>
    <p role="status">
      자산 ID <code>{review.id}</code>의 지문 끝 12자리 <code>{review.spkiSha256.slice(-12)}</code>에 해당하는
      사전 승인을 철회합니다. 이 조직에서 같은 지문을 다시 승인할 수 없습니다.
      철회로 이미 등록된 기기의 세션이 종료됐는지 확인할 수 없습니다.
    </p>
    <div className="onboarding-actions">
      <button className="org-button" type="button" data-testid="enrollment-confirm-revoke" disabled={!canWrite}
        onClick={() => { if (revocation) submit(revocation); }}>철회 확인</button>
      <button className="org-button" type="button" onClick={() => setConfirmed(false)}>취소</button>
    </div>
  </> : <button className="org-button" type="button" data-testid="enrollment-revoke" disabled={!canWrite}
    onClick={() => setConfirmed(true)}>철회</button>;
}

export function EnrollmentReviewPanel({ inventory, session, row, onAccessError }: {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly row: OnboardingItem;
  readonly onAccessError: (error: InventoryError) => void;
}) {
  const issueSession = useContext(EnrollmentIssueSession);
  const { state, query, version, staleSession, canWrite } = useEnrollmentReview(
    inventory, session, row, onAccessError, issueSession?.revision, issueSession?.onAccessError,
  );
  const [submitted, setSubmitted] = useState<EnrollmentReviewCommand["action"] | null>(null);
  const [reconciling, setReconciling] = useState<EnrollmentReviewCommand["action"] | null>(null);

  useEffect(() => {
    if (state.kind !== "loading" && state.kind !== "unconfirmed") setSubmitted(null);
  }, [state.kind]);

  function submit(command: EnrollmentReviewCommand) {
    if (!canWrite || state.kind !== "ready") return;
    setReconciling(null);
    setSubmitted(command.action);
    void query(command);
  }

  function refresh() {
    if (state.kind === "unconfirmed" && submitted) setReconciling(submitted);
    setSubmitted(null);
    void query(null);
  }

  return (
    <section className="enrollment-review" aria-label="공개키 사전 승인">
      <p>관리자의 의사를 기록합니다. 기기 등록, 인증서 검증, 보고 또는 원격 접속 권한 부여는 이루어지지 않습니다.
        수동 등록에는 기존 인증서 검증이 필요합니다.</p>
      {staleSession && state.kind !== "stale-session" && <p role="alert">{staleEnrollmentSessionMessage}</p>}
      {state.kind === "loading" ? <p role="status">사전 승인 기록을 확인하는 중입니다.</p>
        : state.kind === "ready" ? <>
          <p data-testid="enrollment-state" role="status">{stateLabels[state.review.state]}</p>
          <dl>
            <dt>조직 ID</dt><dd>{state.review.organizationId}</dd>
            <dt>사업장 ID</dt><dd>{state.review.siteId}</dd>
            <dt>설치 예정 자산 ID</dt><dd>{state.review.id}</dd>
            <dt>공개키 SHA-256 지문</dt>
            <dd><code data-testid="enrollment-fingerprint">{state.review.spkiSha256}</code></dd>
            <dt>변경자</dt><dd>{state.review.actor ?? "없음"}</dd>
            <dt>변경 시각 (UTC)</dt>
            <dd>{state.review.changedAt ? <time dateTime={state.review.changedAt}>{state.review.changedAt}</time> : "없음"}</dd>
          </dl>
          {reconciling && <p role="status" data-testid="enrollment-reconciled">
            {enrollmentRecovery(reconciling, true)}
          </p>}
          <ReviewActions key={version} review={state.review} submit={submit} canWrite={canWrite} />
          <EnrollmentProofPanel key={JSON.stringify([
            session.organization.id, session.principal.id, session.scopeRevision, row.id, row.siteId, state.review.revision,
          ])} inventory={inventory} session={session} row={row} review={state.review} onAccessError={onAccessError} />
        </> : <p role="alert">
          {state.kind === "unconfirmed" && submitted ? enrollmentRecovery(submitted, false) : errors[state.kind]}
        </p>}
      {state.kind !== "denied" && <button className="org-button" type="button" data-testid="enrollment-refresh"
        disabled={state.kind === "loading"} onClick={refresh}>
        다시 조회
      </button>}
    </section>
  );
}
