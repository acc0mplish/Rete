import { useRef, useState } from "react";
import type { RetryPlan } from "./prepareWatchRetry.ts";
import { retryCount } from "./retryCount.ts";
import "./watchRetry.css";

export function RetryPanel({ plan, onStart }: {
  plan: RetryPlan;
  onStart: (plan: RetryPlan) => void;
}) {
  const [stage, setStage] = useState<"ready" | "confirm" | "submitted">("ready");
  const submitted = useRef(false);
  const { operationId, targets } = plan.body;

  return <section className="rm-watch-retry" aria-label="정기 보고 재확인">
    {stage === "ready" ? <button type="button" data-testid="batch-retry-prepare"
      onClick={() => setStage("confirm")}>
      {retryCount(targets.length)} 준비
    </button> : <>
      <p>{retryCount(targets.length)}</p>
      <dl>
        <dt>원작업 ID</dt><dd><code>{plan.parentId}</code></dd>
        <dt>새 작업 ID</dt><dd><code>{operationId}</code></dd>
      </dl>
      <ul aria-label="선택 기기 ID">
        {targets.map(({ id }) => <li key={id}><code>{id}</code></li>)}
      </ul>
      <p>재대조 결과의 유효 시간은 120초이며 서버가 판단합니다.</p>
      <p>확인하면 서버가 선택 기기의 다음 정기 보고를 15분 동안 기다립니다. 기기에 보고를 요청하거나 보고 주기를 변경하지 않습니다.</p>
      <p>설치본에서 시작한 시도의 결과를 확인할 수 없으면 재확인이 차단될 수 있습니다. 현장 저널과 보고 순번을 수동으로 대조해 주세요.</p>
      <button type="button" data-testid="batch-retry-confirm" disabled={stage === "submitted"}
        onClick={() => {
          if (submitted.current) return;
          submitted.current = true;
          setStage("submitted");
          onStart(plan);
        }}>
        재확인 시작
      </button>
      <button type="button" data-testid="batch-retry-cancel" disabled={stage === "submitted"}
        onClick={() => setStage("ready")}>
        취소
      </button>
    </>}
  </section>;
}
