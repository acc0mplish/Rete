import { useId } from "react";
import type { AssetReadRow } from "./assetBatchRead.ts";
import { parseRolloutStart, rolloutResult, type RolloutResult } from "./rolloutWindow.ts";

export const rolloutLabels = {
  within: "30분 이내",
  late: "30분 초과",
  before: "시작 전 등록",
  unknown: "미확인",
} satisfies Record<RolloutResult, string>;

export function RolloutWindow({ rows, value, onChange }: {
  rows: readonly AssetReadRow[];
  value: string;
  onChange: (value: string) => void;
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
        {invalid && <p id={errorId}>시작 시각을 예시와 같은 UTC 형식으로 입력하세요.</p>}
        {end !== null && (
          <div data-testid="asset-batch-window-summary">
            <p>전체 {rows.length}대 기준 · UTC 종료 시각 <time dateTime={end}>{end}</time></p>
            <p>{(["within", "late", "before", "unknown"] as const).map(result =>
              `${rolloutLabels[result]} ${counts[result]}대`
            ).join(" · ")}</p>
          </div>
        )}
      </div>
      <p>등록과 첫 수신 기록을 대조합니다. 실제 배포 성공 여부는 이 대조로 판단할 수 없습니다.</p>
      <p>교체·이동·세대 불일치·근거 부족은 미확인으로 집계합니다.</p>
    </div>
  );
}
