import { useId } from "react";
import { validTimestamp } from "../../../management/groupHealth.ts";
import type { AssetReadRow } from "./assetBatchRead.ts";
import { parseRolloutStart, rolloutResult, type RolloutFilter, type RolloutResult } from "./rolloutWindow.ts";

const results = ["within", "late", "before", "unknown"] as const;
const reviewLabel = "30분 이내 확인 제외";

export const rolloutLabels = {
  within: "30분 이내",
  late: "30분 초과",
  before: "시작 전 등록",
  unknown: "미확인",
} satisfies Record<RolloutResult, string>;

export function RolloutWindow({ rows, value, onChange, filter = "all", onFilter }: {
  rows: readonly AssetReadRow[];
  value: string;
  onChange: (value: string) => void;
  filter?: RolloutFilter;
  onFilter?: (value: RolloutFilter) => void;
}) {
  const hintId = useId();
  const errorId = useId();
  const start = parseRolloutStart(value);
  const invalid = value.trim() !== "" && start === null;
  const end = start === null ? null : new Date(start + 1_800_000).toISOString();
  const counts: Record<RolloutResult, number> = { within: 0, late: 0, before: 0, unknown: 0 };
  if (start !== null) {
    for (const row of rows) counts[rolloutResult(row, start)]++;
  }

  return (
    <div className="rm-asset-rollout-window">
      <label>
        작업 시작 시각 (UTC)
        <input
          type="text"
          data-testid="asset-batch-start"
          autoComplete="off"
          spellCheck={false}
          aria-describedby={invalid ? `${hintId} ${errorId}` : hintId}
          aria-invalid={invalid || undefined}
          value={value}
          onChange={event => onChange(event.currentTarget.value)}
        />
      </label>
      <p id={hintId}>형식 예시 <code>2026-12-29T00:00:00.000Z</code></p>
      <div role="status">
        {invalid && <p id={errorId}>{validTimestamp(value.trim())
          ? "종료 시각이 9999년을 넘습니다."
          : "시작 시각을 예시와 같은 UTC 형식으로 입력하세요."}</p>}
        {end !== null && (
          <div data-testid="asset-batch-window-summary">
            <p>전체 {rows.length}대 기준 · UTC 종료 시각 <time dateTime={end}>{end}</time></p>
            <p>{results.map(result =>
              `${rolloutLabels[result]} ${counts[result]}대`
            ).join(" · ")}</p>
            <p>{reviewLabel} {rows.length - counts.within}대</p>
          </div>
        )}
      </div>
      {start !== null && onFilter && (
        <label>
          시간 대조 결과
          <select data-testid="asset-batch-window-filter" value={filter}
            onChange={event => onFilter(event.currentTarget.value as RolloutFilter)}>
            <option value="all">전체</option>
            <option value="review">{reviewLabel}</option>
            {results.map(result => <option key={result} value={result}>{rolloutLabels[result]}</option>)}
          </select>
        </label>
      )}
      <p>등록과 첫 수신 기록을 대조합니다. 실제 배포 성공 여부는 이 대조로 판단할 수 없습니다.</p>
      <p>교체·이동·세대 불일치·근거 부족은 미확인으로 집계합니다.</p>
      <p>근거 부족은 실제 실패를 뜻하지 않습니다.</p>
    </div>
  );
}
