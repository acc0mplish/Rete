import type { AssignmentGap } from "./contracts.ts";

const options = [
  ["group", "그룹 미배정"],
  ["owner", "담당자 미배정"],
  ["tags", "태그 없음"],
  ["any", "하나 이상 미배정"],
] as const satisfies readonly (readonly [AssignmentGap, string])[];

export function AssignmentGapFilter({ value, onChange }: {
  readonly value?: AssignmentGap | null;
  readonly onChange: (value: AssignmentGap | null) => void;
}) {
  return (
    <select aria-label="분류 배정 상태" data-testid="assignment-gap-filter" value={value ?? ""}
      onChange={event => onChange(options.find(([key]) => key === event.currentTarget.value)?.[0] ?? null)}>
      <option value="">배정 상태 전체</option>
      {options.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </select>
  );
}
