import type { TransitionKind } from "./policyTransitions.ts";

export const transitionLabels: Record<TransitionKind, string> = {
  both: "기능·유효 설정 모두 변경",
  feature: "기능 상태만 변경",
  policy: "유효 설정만 변경",
  same: "변화 없음",
  unknown: "비교 불가",
};

type TransitionFilter = TransitionKind | "all";

export function PolicyTransitionFilter({ value, onChange }: {
  value: TransitionFilter;
  onChange: (value: TransitionFilter) => void;
}) {
  return (
    <label>
      직전 순번 대비
      <select data-testid="policy-features-change" value={value}
        onChange={event => onChange(event.currentTarget.value as TransitionFilter)}>
        <option value="all">전체</option>
        {Object.entries(transitionLabels).map(([kind, label]) => (
          <option key={kind} value={kind}>{label}</option>
        ))}
      </select>
    </label>
  );
}
