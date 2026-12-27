import { useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
  EnrollmentProof, EnrollmentReview, InventoryError, ManagementSession, OnboardingItem,
} from "./contracts.ts";
import {
  createEnrollmentCodeIssue, ENROLLMENT_CODE_LIFETIME, enrollmentCodeRequest, enrollmentCodeWindow,
} from "./useOnboardingQueue.ts";
import type { EnrollmentCodeState, OnboardingReader } from "./useOnboardingQueue.ts";
import "./enrollmentCode.css";

type Props = {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly row: OnboardingItem;
  readonly review: EnrollmentReview;
  readonly proof: EnrollmentProof;
  readonly onAccessError: (error: InventoryError) => void;
};

const IDLE = { kind: "idle" } as const;

function IssueCode({ inventory, session, row, review, proof, onAccessError, verifiedAt }: Props & {
  readonly verifiedAt: string;
}) {
  const [state, setState] = useState<EnrollmentCodeState>(IDLE);
  const [now, setNow] = useState(Date.now);
  const issue = useRef<ReturnType<typeof createEnrollmentCodeIssue> | null>(null);
  useLayoutEffect(() => {
    setState(IDLE);
    const current = createEnrollmentCodeIssue(inventory, session, row, review, proof, setState, onAccessError);
    issue.current = current;
    const hide = () => flushSync(() => current.hide());
    const visibility = () => {
      if (document.hidden) hide();
      else setNow(Date.now());
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", hide);
    return () => {
      issue.current = null;
      current.close();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", hide);
    };
  }, [inventory, session, row, review, proof, onAccessError]);

  const data = state.kind === "visible" ? state.data : null;
  const fresh = enrollmentCodeWindow(verifiedAt, now);
  useLayoutEffect(() => {
    if (state.kind !== "idle" && !data) return;
    const instant = Date.now();
    if (data && !enrollmentCodeWindow(data.issuedAt, instant)) {
      issue.current?.hide();
      return;
    }
    const start = Date.parse(data?.issuedAt ?? verifiedAt);
    const end = Date.parse(data?.expiresAt ?? verifiedAt) + (data ? 0 : ENROLLMENT_CODE_LIFETIME);
    const boundary = instant < start ? start : end;
    const delay = boundary > instant ? Math.min(1_000, boundary - instant) : 1_000;
    const timer = window.setTimeout(() => {
      const next = Date.now();
      if (data && !enrollmentCodeWindow(data.issuedAt, next)) issue.current?.hide();
      else setNow(next);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [state.kind, data, verifiedAt, now]);

  return <section className="enrollment-code" aria-label="시험용 일회용 등록 코드">
    <p>개발 환경 시험용 코드입니다. 발급 후 10분간 유효하며 화면에는 한 번만 표시됩니다.
      실제 기기 등록, 인증서 발급, 보고 및 원격 접속 권한 부여는 이루어지지 않습니다.</p>
    {state.kind === "idle" && <>
      <button className="org-button" type="button" data-testid="enrollment-code-issue"
        disabled={!fresh} onClick={() => {
          if (!document.hidden) void issue.current?.issue();
        }}>시험용 코드 발급</button>
      {!fresh && <p role="status">최근 10분 이내 서명 확인이 필요합니다. 새 질문부터 진행해 주세요.</p>}
    </>}
    {state.kind === "issuing" && <p role="status">시험용 코드를 발급하는 중입니다.</p>}
    {state.kind === "failed" && <p role="alert">코드를 표시할 수 없습니다. 새 질문부터 진행해 주세요.</p>}
    {state.kind === "cleared" && <p role="status">코드 표시를 종료했습니다. 새 질문부터 진행해 주세요.</p>}
    {data && <>
      <code data-testid="enrollment-code-value">{data.code}</code>
      <p>만료 시각 (UTC) <time dateTime={data.expiresAt}>{data.expiresAt}</time></p>
      <button className="org-button" type="button" data-testid="enrollment-code-hide"
        onClick={() => issue.current?.hide()}>코드 숨기기</button>
    </>}
  </section>;
}

export function EnrollmentCodePanel(props: Props) {
  const { inventory, session, row, review, proof } = props;
  const request = enrollmentCodeRequest(inventory, session, row, review, proof);
  return request && <IssueCode {...props} verifiedAt={request.verifiedAt} />;
}
