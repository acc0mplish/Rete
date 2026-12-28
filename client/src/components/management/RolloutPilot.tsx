import type { PilotImpact } from "./rolloutPilot.ts";

type PilotFilter = "all" | "gaps" | "affected";

export function RolloutPilot({ impact, value, onChange }: {
  impact: PilotImpact | null;
  value: PilotFilter;
  onChange: (value: PilotFilter) => void;
}) {
  if (impact === null) return <p>시험군 영향 대조 불가</p>;

  return <>
    <label>시험군 영향
      <select data-testid="rollout-pilot-filter" value={value}
        onChange={event => onChange(event.currentTarget.value as PilotFilter)}>
        <option value="all">전체</option>
        <option value="gaps">시험군 목표 미충족</option>
        <option value="affected">영향받는 후속 후보</option>
      </select>
    </label>
    <p data-testid="rollout-pilot-summary">
      부족 그룹 {impact.groups}개 · 시험군 미충족 {impact.gaps.size}대 · 후속 후보 {impact.affected.size}대
    </p>
    <p>후속 후보에는 같은 그룹의 전체 후속 단계가 포함됩니다. 이 대조로 설치 실패, 실제 배포 중단, 확대 승인 여부를 판정할 수 없습니다.</p>
  </>;
}
