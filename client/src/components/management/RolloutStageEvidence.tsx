import type { FollowupRow } from "./rolloutFollowup.ts";
import { stageEvidence } from "./rolloutStageEvidence.ts";
import "./rolloutStageEvidence.css";

export function RolloutStageEvidence({ rows }: { rows: readonly FollowupRow[] }) {
  const evidence = stageEvidence(rows);

  return <div className="rm-stage-evidence" data-testid="rollout-stage-evidence">
    {evidence ? <p>
      목표 충족 {evidence.met}/{evidence.total}대 · 필요 {evidence.required}대 · 부족 {evidence.shortfall}대 · 추가 확인 {evidence.unresolved}대
    </p> : <p>단계별 목표 재보고 수치 비교 불가</p>}
  </div>;
}

export function RolloutStageNotice() {
  return <div className="rm-stage-evidence">
    <p>최초 후보를 기준으로 목표를 충족한 재보고 수를 비교합니다. 제안 기준은 시험군 전원, 후속 단계는 95% 초과입니다.</p>
    <p>목표 미달만으로 설치 오류를 판단할 수 없습니다. 새 보고 대기, 확인 불가, 기준 변경은 추가 확인에 포함합니다.</p>
    <p>수치 충족은 확대 승인을 뜻하지 않으며 다음 단계로 자동 확대되지 않습니다.</p>
    <p>최초 조회 시각은 설치 시작 시각이 아니므로 15분 기준을 판정할 수 없습니다. 실제 실패율, 패키지·서명·세션 검증 결과, 보류·취소 여부도 판정할 수 없습니다.</p>
  </div>;
}
