import type { GroupRecoveriesPage, OrganizationViewProps } from "./contracts.ts";
import { recoverySummary } from "./recoverySummary.ts";

const statusLabels = {
  delayed: "지연",
  "long-unreported": "장기 미보고",
  "never-reported": "최초 미보고",
};

export function RecoveryNextSteps({ page, onBrowseClients }: {
  page: GroupRecoveriesPage;
  onBrowseClients?: OrganizationViewProps["onBrowseClients"];
}) {
  const summary = recoverySummary(page);
  if (summary === null) return null;

  return (
    <div data-testid="group-recovery-next">
      <dl>
        <dt>현재 지연 합계 (지연 및 장기 미보고)</dt><dd>{summary.late}대</dd>
        <dt>현재 최초 미보고</dt><dd>{summary.never}대</dd>
      </dl>
      <p>선택 단계의 최근 24시간 수신 근거 {summary.matching}대 중 미표시 {summary.hidden}대</p>
      {onBrowseClients && summary.targets.length > 0 && <>
        <p>기기 목록은 현재 상태를 다시 조회하므로 대수가 달라질 수 있습니다.</p>
        {summary.targets.map(({ status, count }) => (
          <p key={status}>
            <button type="button" className="org-button" data-testid={`group-recovery-browse-${status}`}
              onClick={() => onBrowseClients(page.siteId, page.groupId, { status, reportMode: "accepting" })}>
              {statusLabels[status]} 기기 보기 ({count}대)
            </button>
          </p>
        ))}
      </>}
    </div>
  );
}
