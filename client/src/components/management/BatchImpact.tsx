import { useId } from "react";
import type { batchImpact } from "./batchTriage.ts";
import type { BatchWatchItem } from "./contracts.ts";
import { statusLabels, type StatusFilter } from "./followUpStatus.ts";

type StateFilter = BatchWatchItem["state"] | "all";

export function BatchImpact({ pairs, total, labels, state, status, onSelect }: {
  readonly pairs: NonNullable<ReturnType<typeof batchImpact>>;
  readonly total: number;
  readonly labels: Readonly<Record<BatchWatchItem["state"], string>>;
  readonly state: StateFilter;
  readonly status: StatusFilter;
  readonly onSelect: (state: StateFilter, status: StatusFilter) => void;
}) {
  const headingId = useId();
  return <section className="rm-batch-impact" data-testid="batch-impact" aria-labelledby={headingId}>
    <h3 id={headingId}>원작업과 현재 보고 상태 대조</h3>
    <p>전체 대상 {total}대</p>
    <p>조합을 선택해도 다른 필터는 유지됩니다. 이 대조로 원격 작업 성공이나 복구 여부를 판단할 수 없습니다.</p>
    <button type="button" className="org-button" data-testid="batch-impact-all"
      aria-pressed={state === "all" && status === "all"} onClick={() => onSelect("all", "all")}>
      전체 조합
    </button>
    {pairs.map(pair => <button key={`${pair.state}:${pair.status}`} type="button" className="org-button"
      data-testid="batch-impact-pair" aria-pressed={state === pair.state && status === pair.status}
      onClick={() => onSelect(pair.state, pair.status)}>
      원작업 {labels[pair.state]} · 현재 {statusLabels[pair.status]} · {pair.count}대
    </button>)}
  </section>;
}
