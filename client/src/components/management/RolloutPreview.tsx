import { useId, useState } from "react";
import { originalReadiness } from "../../../management/preflightRecovery.ts";
import { OS_LABELS, type BulkPreflightPage } from "./contracts.ts";
import { PreflightTime } from "./PreflightVersions.tsx";
import { rolloutPlan, type RolloutPlan } from "./rolloutPlan.ts";
import { RolloutRows } from "./RolloutRows.tsx";
import { RolloutRecheck, type RolloutRecheckAccess } from "./RolloutRecheck.tsx";
import { InstallReadiness } from "./InstallReadiness.tsx";
import { useRolloutRecoveryHistory, type QueryHistory } from "./rolloutRecoveryHistory.ts";
import "./rolloutPreview.css";

export function RolloutPreview({ page, recheck }: { page: BulkPreflightPage; recheck?: RolloutRecheckAccess }) {
  const panelId = useId();
  const history = useRolloutRecoveryHistory(page, recheck);
  const [draft, setDraft] = useState<{ page: BulkPreflightPage; plan: RolloutPlan | null } | null>(null);
  if (draft && draft.page !== page) setDraft(null);
  const current = draft?.page === page ? draft : null;

  return <div className="rm-rollout-preview">
    <button type="button" data-testid="rollout-toggle" aria-expanded={current !== null}
      aria-controls={current ? panelId : undefined}
      onClick={() => setDraft(current ? null : { page, plan: rolloutPlan(page) })}>
      {current ? "시험군 검토 닫기" : "시험군 검토 열기"}
    </button>
    {current && <section id={panelId} className="rm-rollout-panel" aria-label="시험군 검토">
      <RolloutPreviewResults plan={current.plan} original={page}
        recheck={recheck && { original: page, access: recheck, history }} />
    </section>}
  </div>;
}

export function RolloutPreviewResults({ plan, recheck, original = recheck?.original }: {
  plan: RolloutPlan | null;
  original?: BulkPreflightPage;
  recheck?: { original: BulkPreflightPage; access: RolloutRecheckAccess; history?: QueryHistory };
}) {
  if (!plan) return <p role="alert" data-testid="rollout-summary">
    점검 결과를 확인할 수 없어 시험군 초안을 만들지 못했습니다. 설치 전 점검을 다시 조회해 주세요.
  </p>;

  const candidates = plan.total - plan.excluded.length;
  const recheckProps = recheck?.access.inventory.previewPreflight ? recheck : undefined;
  return <>
    <div className="rm-rollout-summary" data-testid="rollout-summary">
      <p>기준 시각 <PreflightTime value={plan.asOf} localized /></p>
      <p>전체 {plan.total}대 · 후보 {candidates}대 · 제외 {plan.excluded.length}대 · 그룹 {plan.groups.length}개</p>
      {candidates === 0 && <p>시험군 후보가 없습니다.</p>}
    </div>
    <p>전체 선택을 기준으로 데스크톱 빌드 보고를 검토합니다. 각 그룹에서 최초 조회 순서대로 최대 5대를 시험군에 넣습니다.</p>
    <p>패키지, 서명, 프로필, 실제 설치본, 활성 세션은 확인하지 않았습니다. 설치 가능 여부, 설치 성공, 자동 확대를 판단할 수 없습니다.</p>
    <p>{recheckProps
      ? "저장하거나 실행하지 않는 초안입니다. 설치 전 점검을 다시 조회하면 초안을 새로 만듭니다. 후속 보고 조회는 현재 초안의 대상과 단계를 유지합니다."
      : "저장하거나 실행하지 않는 초안입니다. 최신 상태는 설치 전 점검을 다시 조회해 확인하세요."}</p>
    {plan.groups.length > 0 && <ul className="rm-rollout-groups" aria-label="시험군 그룹">
      {plan.groups.map(({ os, arch, target, stages }) => <li key={JSON.stringify([os, arch, target])}
        data-testid="rollout-group">
        <p>{OS_LABELS[os]} · 보고 도구 {arch} · 목표 {target}</p>
        <p>시험군 {stages[0].length}대{stages.slice(1).map((stage, index) =>
          ` · 후속 ${index + 1}단계 ${stage.length}대`)}</p>
      </li>)}
    </ul>}
    {recheckProps ? <RolloutRecheck {...recheckProps} /> : original &&
      <InstallReadiness rows={originalReadiness(original, recheck?.history?.current)} asOf={original.asOf} />}
    <RolloutRows plan={plan} />
  </>;
}
