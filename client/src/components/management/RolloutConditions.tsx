import { rolloutConditions, type StageInstallationEvidence } from "../../../management/rolloutConditions.ts";
import { PreflightTime } from "./PreflightVersions.tsx";
import type { FollowupRow } from "./rolloutFollowup.ts";
import "./rolloutConditions.css";

const STATUS_LABELS = { met: "충족", held: "보류", unknown: "확인 불가" };
const percent = new Intl.NumberFormat("ko-KR", { style: "percent", maximumFractionDigits: 2 });

export function RolloutConditions({ rows, baselineAt, asOf, evidence }: {
  rows: readonly FollowupRow[];
  baselineAt: string;
  asOf: string;
  evidence?: StageInstallationEvidence;
}) {
  const stage = rolloutConditions(rows, baselineAt, asOf, evidence);
  const { earliestStart, latestStart, results } = stage;

  return <div className="rm-rollout-conditions" data-testid="rollout-conditions" data-status={stage.status}>
    <h5>시험 기준 {STATUS_LABELS[stage.status]}</h5>
    <p>최초 확정 {stage.total}대 · 정책 승인 {stage.approved ? "기록 있음" : "확인 불가"}</p>
    <p>설치 시작 {earliestStart
      ? <><PreflightTime value={earliestStart} localized />
        {latestStart && latestStart !== earliestStart && <> ~ <PreflightTime value={latestStart} localized /></>}
      </>
      : "확인 불가"} · 시각 누락 {stage.missingStart}대</p>
    {stage.pilot ? <>
      <p>기준은 첫 설치 시작 후 15분 안에 5대 전원 정상 복귀입니다.</p>
      <p>15분 결과 {results
        ? `정상 복귀 ${results.succeeded}/${stage.total}대 · 실패 ${results.failed}대 · 시간 초과 ${results.late}대`
        : "확인 불가"}</p>
    </> : <>
      <p>기준은 성공률 95% 초과, 실패율 5% 미만입니다. 성공 필요 {stage.required}대</p>
      <p>{results
        ? `성공률 ${percent.format(results.succeeded / stage.total)} · 실패율 ${percent.format(results.failed / stage.total)}`
        : "성공률 확인 불가 · 실패율 확인 불가"}</p>
    </>}
    {stage.held > 0 && <p>기준 변경 또는 설치 보류 근거 {stage.held}대</p>}
    {stage.unresolved > 0 && <p>설치 결과 추가 확인 {stage.unresolved}대</p>}
  </div>;
}
