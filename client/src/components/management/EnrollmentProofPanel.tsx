import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { validSessionRevision } from "../../../management/sessionIdentity.ts";
import { EnrollmentIssueSession } from "./EnrollmentIssueSession.ts";
import { EnrollmentCodePanel } from "./EnrollmentCodePanel.tsx";
import { enrollmentRecovery } from "./enrollmentRecovery.ts";
import type { EnrollmentOperation } from "./enrollmentRecovery.ts";
import type {
  EnrollmentProof, EnrollmentProofCommand, EnrollmentReview, InventoryError, ManagementSession, OnboardingItem,
} from "./contracts.ts";
import {
  canProveEnrollment, createEnrollmentProofRequest, enrollmentProofMessage, enrollmentProofVerification,
  staleEnrollmentSessionMessage,
} from "./useOnboardingQueue.ts";
import type { EnrollmentProofState, OnboardingReader } from "./useOnboardingQueue.ts";
import "./enrollmentProof.css";

type Props = {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly row: OnboardingItem;
  readonly review: EnrollmentReview;
  readonly onAccessError: (error: InventoryError) => void;
};

const messages = {
  loading: "서명 확인 상태를 불러오는 중입니다.",
  missing: "이 자산의 사전 승인 후보를 찾을 수 없습니다. 공개키 사전 승인 영역에서 다시 조회해 주세요.",
  unavailable: "서명 확인 상태를 조회하지 못했습니다. 연결을 확인한 뒤 다시 조회해 주세요.",
  "stale-session": staleEnrollmentSessionMessage,
  stale: "승인 또는 질문이 변경되었거나 서명 확인에 실패했습니다. 다시 조회해 현재 질문과 만료 시각을 확인해 주세요.",
  invalid: "서명 확인 요청이 거부되었습니다. 다시 조회한 뒤 현재 질문과 공개키·서명 형식을 확인해 주세요.",
  denied: "서명 확인에 접근할 권한이 없습니다.",
};

function ProofSignature({ proof, submit, canWrite }: {
  readonly proof: EnrollmentProof;
  readonly canWrite: boolean;
  readonly submit: (body: EnrollmentProofCommand) => void;
}) {
  const [publicKey, setPublicKey] = useState("");
  const [signature, setSignature] = useState("");
  const verify = enrollmentProofVerification(proof, publicKey, signature);

  return <>
    <p>아래 JSON 한 줄을 UTF-8로 인코딩해 끝 개행 없이 서명해 주세요.</p>
    <code data-testid="proof-message">{enrollmentProofMessage(proof)}</code>
    <p>만료 시각 (UTC) <time dateTime={proof.expiresAt ?? undefined}>{proof.expiresAt}</time></p>
    <label>
      Ed25519 공개키 (DER SPKI, 패딩 없는 base64url)
      <input type="text" data-testid="proof-public-key" value={publicKey}
        autoComplete="off" autoCapitalize="none" spellCheck={false}
        onChange={event => setPublicKey(event.currentTarget.value)} />
    </label>
    <label>
      Ed25519 서명 (패딩 없는 base64url)
      <input type="text" data-testid="proof-signature" value={signature}
        autoComplete="off" autoCapitalize="none" spellCheck={false}
        onChange={event => setSignature(event.currentTarget.value)} />
    </label>
    <button type="button" className="org-button" data-testid="proof-verify" disabled={!canWrite || !verify}
      onClick={() => { if (verify) submit(verify); }}>서명 확인</button>
  </>;
}

function OpenProof({ inventory, session, row, review, onAccessError }: Props) {
  const issueSession = useContext(EnrollmentIssueSession);
  const activeRevision = issueSession?.revision;
  const revision = validSessionRevision(activeRevision) ? activeRevision : undefined;
  const reportWriteAccessError = issueSession?.onAccessError ?? onAccessError;
  const [staleRevision, setStaleRevision] = useState<string>();
  const staleSession = staleRevision !== undefined && staleRevision === revision;
  const canWrite = revision !== undefined && !staleSession;
  const [state, setState] = useState<EnrollmentProofState>({ kind: "loading" });
  const [recovery, setRecovery] = useState<EnrollmentOperation | null>(null);
  const operation = useRef<EnrollmentProofCommand["action"] | null>(null);
  const request = useRef<ReturnType<typeof createEnrollmentProofRequest> | null>(null);
  useLayoutEffect(() => {
    operation.current = null;
    setRecovery(null);
    const current = createEnrollmentProofRequest(inventory, session, row, review, next => {
      if (next.kind === "stale-session") setStaleRevision(next.revision);
      if (next.kind === "unconfirmed") setRecovery(operation.current);
      if (next.kind !== "loading") operation.current = null;
      setState(next);
    }, onAccessError);
    request.current = current;
    void current.query(null);
    return () => {
      request.current = null;
      current.close();
    };
  }, [inventory, session, row, review, onAccessError]);

  useLayoutEffect(() => {
    request.current?.setSessionRevision(revision, reportWriteAccessError);
  }, [inventory, session, row, review, onAccessError, revision, reportWriteAccessError]);

  const query = (body: EnrollmentProofCommand | null) => {
    if (body) {
      if (!canWrite || operation.current !== null || state.kind !== "ready") return;
      operation.current = body.action;
      setRecovery(null);
    }
    void request.current?.query(body);
  };
  const proof = state.kind === "ready" ? state.proof : null;
  return <>
    <p>사전 승인된 공개키의 서명만 확인합니다. 기기 등록과 인증서 발급, 보고 및 원격 접속 권한은 기존 절차를 따릅니다.
      개인키는 입력하지 마세요.</p>
    <p data-testid="proof-state" role={proof || state.kind === "loading" ? "status" : "alert"}>
      {proof ? proof.state === "verified" ? <>
        서명 확인됨 <time dateTime={proof.verifiedAt ?? undefined}>{proof.verifiedAt}</time>
      </> : proof.state === "pending" ? "서명 확인 대기" : "서명 확인 기록 없음"
        : state.kind === "unconfirmed" ? recovery && enrollmentRecovery(recovery, false)
        : state.kind !== "ready" && messages[state.kind]}
    </p>
    {staleSession && state.kind !== "stale-session" && <p role="alert">{staleEnrollmentSessionMessage}</p>}
    {proof && recovery && <p role="status" data-testid="proof-reconciled">{enrollmentRecovery(recovery, true)}</p>}
    {proof?.state === "pending" && <ProofSignature key={proof.nonce} proof={proof} submit={query} canWrite={canWrite} />}
    {proof?.state === "verified" && <EnrollmentCodePanel
      key={proof.verifiedAt} inventory={inventory} session={session} row={row}
      review={review} proof={proof} onAccessError={onAccessError} />}
    {proof && <>
      <p>새 질문을 만들면 이 계정의 기존 질문과 서명 확인 기록이 대체됩니다.</p>
      <button type="button" className="org-button" data-testid="proof-challenge" disabled={!canWrite}
        onClick={() => query({ action: "challenge", revision: review.revision })}>질문 생성</button>
    </>}
    {state.kind !== "denied" && <button type="button" className="org-button" data-testid="proof-refresh"
      disabled={state.kind === "loading"} onClick={() => query(null)}>다시 조회</button>}
  </>;
}

export function EnrollmentProofPanel(props: Props) {
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!canProveEnrollment(props.inventory, props.session, props.row, props.review)) return null;

  return <section className="enrollment-proof" aria-label="공개키 서명 확인">
    <button type="button" className="org-button" data-testid="proof-toggle"
      aria-controls={id} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      공개키 서명 확인 {open ? "접기" : "펼치기"}
    </button>
    <div id={id} hidden={!open}>
      {open && <OpenProof {...props} />}
    </div>
  </section>;
}
