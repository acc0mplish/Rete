import { useLayoutEffect, useRef, useState } from "react";
import type {
  EnrollmentCodeStatus, EnrollmentProof, EnrollmentReview, InventoryError, ManagementSession, OnboardingItem,
} from "./contracts.ts";
import { createEnrollmentCodeStatusRead } from "./useOnboardingQueue.ts";
import type { EnrollmentCodeStatusState, OnboardingReader } from "./useOnboardingQueue.ts";

export type EnrollmentCodePanelProps = {
  readonly inventory: OnboardingReader;
  readonly session: ManagementSession;
  readonly row: OnboardingItem;
  readonly review: EnrollmentReview;
  readonly proof: EnrollmentProof;
  readonly onAccessError: (error: InventoryError) => void;
};

const messages: Record<EnrollmentCodeStatus["state"], string> = {
  none: "미발급",
  pending: "사용 대기",
  consumed: "사용 확인",
  elapsed: "기간 종료 · 사용 여부 미확인",
  inactive: "비활성 · 사용 여부 미확인",
};

export function EnrollmentCodeStatusPanel({
  inventory, session, row, review, proof, onAccessError,
}: EnrollmentCodePanelProps) {
  const [state, setState] = useState<EnrollmentCodeStatusState>({ kind: "idle" });
  const read = useRef<ReturnType<typeof createEnrollmentCodeStatusRead> | null>(null);

  useLayoutEffect(() => {
    setState({ kind: "idle" });
    const current = createEnrollmentCodeStatusRead(inventory, session, row, review, proof, setState, onAccessError);
    read.current = current;
    return () => {
      read.current = null;
      current.close();
    };
  }, [inventory, session, row, review, proof, onAccessError]);

  return <div className="enrollment-code-status">
    <button className="org-button" type="button" data-testid="enrollment-code-status-read"
      disabled={state.kind === "loading" || state.kind === "denied"} onClick={() => {
        if (!document.hidden) void read.current?.read();
      }}>코드 상태 조회</button>
    {state.kind === "loading" && <p role="status">코드 상태를 조회하는 중입니다.</p>}
    {state.kind === "failed" && <p role="alert">
      코드 상태를 조회하지 못했습니다. ‘코드 상태 조회’ 버튼을 눌러 다시 조회하세요.
    </p>}
    {state.kind === "denied" && <p role="alert">코드 상태를 조회할 권한이 없습니다.</p>}
    {state.kind === "ready" && <div role="status" data-testid="enrollment-code-status">
      <p>{messages[state.data.state]}</p>
      <p>조회 시점 (UTC) <time dateTime={state.data.asOf}>{state.data.asOf}</time> 기준</p>
      {(state.data.issuedAt || state.data.expiresAt || state.data.consumedAt) &&
        <dl className="enrollment-code-status-times" data-testid="code-status-times">
          {state.data.issuedAt && <div>
            <dt>발급 시각 (UTC)</dt>
            <dd><time dateTime={state.data.issuedAt}>{state.data.issuedAt}</time></dd>
          </div>}
          {state.data.expiresAt && <div>
            <dt>만료 시각 (UTC)</dt>
            <dd><time dateTime={state.data.expiresAt}>{state.data.expiresAt}</time></dd>
          </div>}
          {state.data.consumedAt && <div>
            <dt>사용 확인 시각 (UTC)</dt>
            <dd><time dateTime={state.data.consumedAt}>{state.data.consumedAt}</time></dd>
          </div>}
        </dl>}
      {state.data.state === "consumed" && <p>사용한 코드는 재사용할 수 없습니다.</p>}
      <p>실제 기기 등록 여부는 별도로 확인해야 합니다.</p>
    </div>}
  </div>;
}
