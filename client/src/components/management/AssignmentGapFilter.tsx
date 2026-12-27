import { ASSIGNMENT_GAP_OPTIONS } from "./filterLabels.ts";
import type { AssignmentGap } from "./contracts.ts";

export function AssignmentGapFilter({ value, onChange }: {
  readonly value?: AssignmentGap | null;
  readonly onChange: (value: AssignmentGap | null) => void;
}) {
  return (
    <select aria-label="분류 배정 상태" data-testid="assignment-gap-filter" value={value ?? ""}
      onChange={event => onChange(ASSIGNMENT_GAP_OPTIONS.find(([key]) => key === event.currentTarget.value)?.[0] ?? null)}>
      <option value="">배정 상태 전체</option>
      {ASSIGNMENT_GAP_OPTIONS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>
  );
}
