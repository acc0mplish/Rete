import { useContext, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { validSessionRevision } from "../../../management/sessionIdentity.ts";
import { displayRemaining } from "./enrollmentDisplayWindow.ts";
import { EnrollmentIssueSession } from "./EnrollmentIssueSession.ts";
import { EnrollmentCodeStatusPanel } from "./EnrollmentCodeStatusPanel.tsx";
import type { EnrollmentCodePanelProps } from "./EnrollmentCodeStatusPanel.tsx";
import {
  createEnrollmentCodeIssue, ENROLLMENT_CODE_LIFETIME, enrollmentCodeBinding, enrollmentCodeWindow,
} from "./useOnboardingQueue.ts";
import type { EnrollmentCodeState } from "./useOnboardingQueue.ts";
import "./enrollmentCode.css";

const IDLE = { kind: "idle" } as const;

function IssueCode({ verifiedAt, ...props }: EnrollmentCodePanelProps & {
  readonly verifiedAt: string;
}) {
  const { inventory, session, row, review, proof, onAccessError } = props;
  const issueSession = useContext(EnrollmentIssueSession);
  const activeRevision = issueSession?.revision;
  const revision = validSessionRevision(activeRevision) ? activeRevision : undefined;
  const reportIssueAccessError = issueSession?.onAccessError ?? onAccessError;
  const [issued, setIssued] = useState<{ revision: string; state: EnrollmentCodeState } | null>(null);
  const state = issued && issued.revision === revision ? issued.state : IDLE;
  const staleRevision = useRef<string | undefined>(undefined);
  const [now, setNow] = useState(Date.now);
  const issue = useRef<ReturnType<typeof createEnrollmentCodeIssue> | null>(null);
  useLayoutEffect(() => {
    const stale = revision !== undefined && staleRevision.current === revision;
    setIssued(stale ? { revision, state: { kind: "stale-session" } } : null);
    if (revision === undefined || stale) return;
    staleRevision.current = undefined;
    const current = createEnrollmentCodeIssue(inventory, session, row, review, proof, next => {
      if (next.kind === "stale-session") staleRevision.current = revision;
      setIssued({ revision, state: next });
    }, reportIssueAccessError, Date.now, revision);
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
  }, [inventory, session, row, review, proof, reportIssueAccessError, revision]);

  const data = state.kind === "visible" ? state.data : null;
  const fresh = enrollmentCodeWindow(verifiedAt, now);
  useLayoutEffect(() => {
    if (state.kind !== "idle") return;
    const instant = Date.now();
    const start = Date.parse(verifiedAt);
    const end = start + ENROLLMENT_CODE_LIFETIME;
    const boundary = instant < start ? start : end;
    const delay = boundary > instant ? Math.min(1_000, boundary - instant) : 1_000;
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [state.kind, verifiedAt, now]);

  useLayoutEffect(() => {
    if (!data) return;
    const current = issue.current;
    const expiresAt = Date.parse(data.expiresAt);
    const initialWall = Date.now();
    const initialMono = performance.now();
    const initialRemaining = displayRemaining(expiresAt, initialWall, initialMono, initialWall, initialMono);
    if (!initialRemaining || !enrollmentCodeWindow(data.issuedAt, initialWall)) {
      current?.hide();
      return;
    }

    const poll = () => {
      const remaining = displayRemaining(expiresAt, initialWall, initialMono, Date.now(), performance.now());
      if (remaining > 0) timer = window.setTimeout(poll, Math.min(1_000, remaining));
      else flushSync(() => current?.hide());
    };
    let timer = window.setTimeout(poll, Math.min(1_000, initialRemaining));
    return () => window.clearTimeout(timer);
  }, [data]);

  return <section className="enrollment-code" aria-label="시험용 일회용 등록 코드">
    <p>개발 환경 시험용 코드입니다. 발급 후 10분간 유효하며 화면에는 한 번만 표시됩니다.
      실제 기기 등록, 인증서 발급, 보고 및 원격 접속 권한 부여는 이루어지지 않습니다.</p>
    {state.kind === "idle" && inventory.issueEnrollmentCode && <>
      <button className="org-button" type="button" data-testid="enrollment-code-issue"
        disabled={!revision || !fresh} onClick={() => {
          if (!document.hidden) void issue.current?.issue();
        }}>시험용 코드 발급</button>
      {!fresh && <p role="status">최근 10분 이내 서명 확인이 필요합니다. 새 질문부터 진행해 주세요.</p>}
    </>}
    {state.kind === "issuing" && <p role="status">시험용 코드를 발급하는 중입니다.</p>}
    {state.kind === "failed" && <p role="alert">코드를 표시할 수 없습니다. 새 질문부터 진행해 주세요.</p>}
    {state.kind === "stale-session" && <p role="alert">
      로그인 세션이 변경되었습니다. 페이지를 새로고침한 뒤 등록 검토를 다시 확인해 주세요.
    </p>}
    {state.kind === "cleared" && <p role="status">코드 표시를 종료했습니다. 새 질문부터 진행해 주세요.</p>}
    {data && <>
      <code data-testid="enrollment-code-value">{data.code}</code>
      <p>만료 시각 (UTC) <time dateTime={data.expiresAt}>{data.expiresAt}</time></p>
      <button className="org-button" type="button" data-testid="enrollment-code-hide"
        onClick={() => issue.current?.hide()}>코드 숨기기</button>
    </>}
    {inventory.enrollmentCodeStatus && state.kind !== "issuing" && !data &&
      <EnrollmentCodeStatusPanel {...props} />}
  </section>;
}

export function EnrollmentCodePanel(props: EnrollmentCodePanelProps) {
  const { inventory, session, row, review, proof } = props;
  if (!inventory.issueEnrollmentCode && !inventory.enrollmentCodeStatus) return null;
  const binding = enrollmentCodeBinding(inventory, session, row, review, proof);
  return binding && <IssueCode {...props} verifiedAt={binding.verifiedAt} />;
}
