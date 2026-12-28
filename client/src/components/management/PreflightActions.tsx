import { useId } from "react";
import type { BulkPreflightItem } from "./contracts.ts";
import { actionCounts, type PreflightAction } from "./preflightActions.ts";

export const actionLabels = {
  evidence: "점검 근거 확인",
  space: "설치 공간 확보",
  platform: "운영체제 조치",
  unknown: "진단 정보 확인",
  none: "해당 사유 없음",
} satisfies Record<PreflightAction, string>;

const actions = Object.keys(actionLabels) as PreflightAction[];
type Filter = PreflightAction | "all";

export function PreflightActions({ items, value, onChange }: {
  items: readonly BulkPreflightItem[];
  value: Filter;
  onChange: (value: Filter) => void;
}) {
  const hintId = useId();
  const counts = actionCounts(items);

  return <>
    <p data-testid="bulk-preflight-action-summary" role="status">
      후속 조치별 대수 (전체 결과 기준, 기기당 한 번 집계) · 전체 {items.length}대 · {actions.map(action => `${actionLabels[action]} ${counts[action]}대`).join(" · ")}
    </p>
    <label>후속 조치 필터
      <select data-testid="bulk-preflight-action" value={value} aria-describedby={hintId}
        onChange={event => onChange(event.currentTarget.value as Filter)}>
        <option value="all">전체 ({items.length}대)</option>
        {actions.map(action => (
          <option key={action} value={action}>{actionLabels[action]} ({counts[action]}대)</option>
        ))}
      </select>
    </label>
    <p id={hintId}>우선순위는 점검 근거, 설치 공간, 운영체제, 진단 정보 순입니다. 다른 사유는 기기별 점검 상세에서 확인하세요. 이 분류로 설치 성공 여부를 판단할 수 없습니다.</p>
  </>;
}
