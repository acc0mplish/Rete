import { useId } from "react";
import type { ReceiptTiming } from "./batchReceiptTiming.ts";

export const timingLabels = {
  later: "종료 후 수신",
  earlier: "종료 시점 또는 이전 수신",
  missing: "수신 기록 없음",
  held: "대조 보류",
  other: "대상 아님",
} satisfies Record<ReceiptTiming, string>;

const timings = Object.keys(timingLabels) as ReceiptTiming[];
type TimingFilter = ReceiptTiming | "all";

export function ReceiptTimingFilter({ counts, value, onChange }: {
  readonly counts: ReadonlyMap<ReceiptTiming, number>;
  readonly value: TimingFilter;
  readonly onChange: (value: TimingFilter) => void;
}) {
  const descriptionId = useId();
  const total = timings.reduce((sum, timing) => sum + (counts.get(timing) ?? 0), 0);
  return <>
    <label>미완료 종료 시각 대조
      <select data-testid="batch-timing-filter" value={value} aria-describedby={descriptionId}
        onChange={event => onChange(event.currentTarget.value as TimingFilter)}>
        <option value="all">전체 ({total}대)</option>
        {timings.map(timing => <option key={timing} value={timing}>
          {timingLabels[timing]} ({counts.get(timing) ?? 0}대)
        </option>)}
      </select>
    </label>
    <p id={descriptionId}>
      원작업이 만료, 중단, 취소된 기기의 종료 시각과 마지막 정기 보고 수신 시각을 대조합니다.
      수집 장애, 보고 정지, 시각 보류 또는 대조 근거가 일치하지 않거나 유효하지 않으면 대조를 보류합니다.
      종료 후 수신은 원작업 성공이나 장애 복구를 뜻하지 않습니다.
    </p>
  </>;
}
