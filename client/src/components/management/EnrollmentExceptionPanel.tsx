import { useState } from "react";
import type {
  EnrollmentException, EnrollmentExceptionCommand, InventoryError, ManagementSession, OnboardingItem,
} from "./contracts.ts";
import { enrollmentRecovery, type EnrollmentOperation } from "./enrollmentRecovery.ts";
import { exceptionReasons, exceptionRetries } from "./exceptionLabels.ts";
import { ExceptionHistory } from "./ExceptionHistory.tsx";
import { useEnrollmentException, useExceptionHistory } from "./useOnboardingQueue.ts";
import type { OnboardingReader } from "./useOnboardingQueue.ts";
import "./enrollmentException.css";

const seoulTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "long", timeStyle: "short", hourCycle: "h23", timeZone: "Asia/Seoul",
});

const errors = {
  missing: "설치 예정 기기를 찾을 수 없습니다. 목록을 다시 조회해 기기가 있는지 확인해 주세요.",
  unavailable: "등록 예외를 조회할 수 없습니다. 갱신을 눌러 다시 조회해 주세요.",
  stale: "등록 예외가 이미 변경되었습니다. 갱신 후 다시 시도해 주세요.",
  denied: "등록 예외에 접근할 권한이 없습니다.",
};

function ExceptionActions({ data, principalId, submit }: {
  readonly data: EnrollmentException;
  readonly principalId: string;
  readonly submit: (command: EnrollmentExceptionCommand) => void;
}) {
  const [reason, setReason] = useState<keyof typeof exceptionReasons | "">(data.reason ?? "");
  const [retry, setRetry] = useState<keyof typeof exceptionRetries | "">(data.retry ?? "");
  const takeover = data.ownerId !== null && data.ownerId !== principalId;
  return <>
    <label>
      등록 장애 사유
      <select value={reason} data-testid="exception-reason"
        onChange={event => setReason(event.currentTarget.value as typeof reason)}>
        <option value="">선택</option>
        {Object.entries(exceptionReasons).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    <label>
      재시도 준비 상태
      <select value={retry} data-testid="exception-retry"
        onChange={event => setRetry(event.currentTarget.value as typeof retry)}>
        <option value="">선택</option>
        {Object.entries(exceptionRetries).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    <div className="onboarding-actions">
      <button className="org-button" type="button" data-testid="exception-save" disabled={!reason || !retry}
        onClick={() => { if (reason && retry) submit({ revision: data.revision, reason, retry }); }}>
        {takeover ? "인수 및 저장" : "저장"}
      </button>
      <button className="org-button" type="button" data-testid="exception-clear" disabled={data.ownerId === null}
        onClick={() => submit({ revision: data.revision, reason: null, retry: null })}>
        해제
      </button>
    </div>
  </>;
}

export function EnrollmentExceptionPanel({ inventory, session, row, onAccessError }: {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly row: OnboardingItem;
  readonly onAccessError: (error: InventoryError) => void;
}) {
  const { state, query } = useEnrollmentException(inventory, session, row, onAccessError);
  const history = useExceptionHistory(inventory, session, row, state.kind === "ready" ? state.data : null,
    onAccessError);
  const [recovery, setRecovery] = useState<{
    operation: Extract<EnrollmentOperation, "save" | "clear">;
    checking: boolean;
  } | null>(null);

  function refresh(command: EnrollmentExceptionCommand | null) {
    if (command) {
      setRecovery({ operation: command.reason === null ? "clear" : "save", checking: false });
    } else if (state.kind === "unconfirmed" && recovery) {
      setRecovery({ operation: recovery.operation, checking: true });
    }
    history.close();
    void query(command);
  }

  return (
    <section className="rm-enrollment-exception" aria-label="등록 예외">
      <p>운영 메모를 기록합니다. 실제 등록이나 재시도는 실행되지 않습니다.</p>
      {state.kind === "loading" ? <p role="status">등록 예외를 확인하는 중입니다.</p>
        : state.kind === "ready" ? <>
          {state.data.ownerId === null ? <p role="status">등록 예외 미설정</p> : <dl>
            <dt>담당자 ID</dt><dd>{state.data.ownerId}</dd>
            <dt>변경 시각</dt>
            <dd>{state.data.changedAt && <time dateTime={state.data.changedAt}>
              {seoulTime.format(new Date(state.data.changedAt))} KST
            </time>}</dd>
          </dl>}
          {recovery?.checking && <p role="status" data-testid="exception-reconciled">
            {enrollmentRecovery(recovery.operation, true)}
          </p>}
          <ExceptionActions key={state.data.revision} data={state.data} principalId={session.principal.id}
            submit={refresh} />
          {history.supported && <ExceptionHistory state={history.state} read={history.read} close={history.close} />}
        </> : <p role="alert">{state.kind === "unconfirmed"
          ? (recovery ? enrollmentRecovery(recovery.operation, false)
            : "변경 결과를 확인할 수 없습니다. 다시 전송하지 말고 갱신해 주세요.")
          : errors[state.kind]}</p>}
      {state.kind !== "denied" && <button className="org-button" type="button" data-testid="exception-refresh"
        disabled={state.kind === "loading"} onClick={() => refresh(null)}>
        갱신
      </button>}
    </section>
  );
}
