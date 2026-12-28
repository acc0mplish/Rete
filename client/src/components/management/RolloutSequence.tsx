import type { SequenceImpact } from "./rolloutSequence.ts";

type SequenceFilter = "all" | "gaps" | "affected";

export function RolloutSequence({ impact, value, onChange }: {
  impact: SequenceImpact | null;
  value: SequenceFilter;
  onChange: (value: SequenceFilter) => void;
}) {
  if (impact === null) return <p>단계별 영향 비교 불가</p>;

  return <>
    <label>단계별 영향
      <select data-testid="rollout-sequence-filter" value={value}
        onChange={event => onChange(event.currentTarget.value as SequenceFilter)}>
        <option value="all">전체</option>
        <option value="gaps">첫 확인 단계 미충족 기기</option>
        <option value="affected">이후 후보</option>
      </select>
    </label>
    <p data-testid="rollout-sequence-summary">
      확인 필요 그룹 {impact.groups}개 · 우선 확인 {impact.gaps.size}대 · 이후 후보 {impact.affected.size}대
    </p>
    <p>그룹별로 목표 충족 수가 부족하거나 미확인 기기가 있는 첫 단계를 기준으로 봅니다. 실제 설치 실패나 확대 승인 여부는 별도 확인이 필요합니다.</p>
  </>;
}
