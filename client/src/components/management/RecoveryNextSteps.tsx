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
  const { impact } = page;
  if (summary === null || !impact) return null;
  const { suspended, pending } = impact;

  return (
    <div data-testid="group-recovery-next">
      <dl>
        <dt>현재 지연 합계 (지연 및 장기 미보고)</dt><dd>{summary.late}대</dd>
        <dt>현재 최초 미보고</dt><dd>{summary.never}대</dd>
      </dl>
      <p>선택 단계의 최근 24시간 수신 근거 {summary.matching}대 중 미표시 {summary.hidden}대</p>
      {suspended > 0 && (
        <p>보고 정지 기기 {suspended}대는 지연 기기와 별도로 확인하세요.</p>
      )}
      {pending > 0 && (
        <p data-testid="group-recovery-clock">
          조회 시각 이후 수신한 기기 {pending}대는 서버 시각과 수집 기록을 확인한 후 다시 조회하세요.
        </p>
      )}
      {onBrowseClients && (summary.targets.length > 0 || suspended > 0) && <>
        <p>기기 목록은 현재 상태를 다시 조회하므로 대수가 달라질 수 있습니다.</p>
        {summary.targets.map(({ status, count }) => (
          <p key={status}>
            <button type="button" className="org-button" data-testid={`group-recovery-browse-${status}`}
              onClick={() => onBrowseClients(page.siteId, page.groupId, { status, reportMode: "accepting" })}>
              {statusLabels[status]} 기기 보기 ({count}대)
            </button>
          </p>
        ))}
        {suspended > 0 && (
          <p>
            <button type="button" className="org-button" data-testid="group-recovery-browse-suspended"
              onClick={() => onBrowseClients(page.siteId, page.groupId, { reportMode: "suspended" })}>
              보고 정지 기기 보기 ({suspended}대)
            </button>
          </p>
        )}
      </>}
    </div>
  );
}
