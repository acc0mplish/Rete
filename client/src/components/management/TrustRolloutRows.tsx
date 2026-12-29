import { trustRowAction, trustKst } from "./trustRowEvidence.ts";
import type { TrustRolloutPage, TrustRolloutStatus } from "./trustRolloutTypes.ts";
import { TRUST_ROLLOUT_STATUSES } from "./trustRolloutTypes.ts";

export const STATUS_LABELS: Readonly<Record<TrustRolloutStatus, string>> = {
  target: "새 키 보고",
  previous: "이전 키 보고",
  unexpected: "다른 키 보고",
  unreported: "미확인",
  stale: "보고 오래됨",
  suspended: "보고 정지",
  outage: "수집 장애",
};

export function TrustRolloutFilters({ counts, selected, deviceSelected, disabled, onSelect }: {
  counts: TrustRolloutPage["counts"] | undefined;
  selected: TrustRolloutStatus | undefined;
  deviceSelected: boolean;
  disabled: boolean;
  onSelect: (status: TrustRolloutStatus | undefined) => void;
}) {
  return (
    <div className="mgmt-trust-rollout__counts" role="group" aria-label="기기 상태 필터">
      <button type="button" className="org-button" data-testid="trust-rollout-filter-all"
        aria-pressed={!deviceSelected && selected === undefined} disabled={disabled} onClick={() => onSelect(undefined)}>
        전체
      </button>
      {TRUST_ROLLOUT_STATUSES.map(status => (
        <button key={status} type="button" className="org-button" data-testid={`trust-rollout-filter-${status}`}
          aria-pressed={!deviceSelected && selected === status} disabled={disabled} onClick={() => onSelect(status)}>
          {STATUS_LABELS[status]}{counts && ` · ${counts[status]}대`}
        </button>
      ))}
    </div>
  );
}

export function TrustRolloutResults({ page }: { page: TrustRolloutPage }) {
  const deviceSearch = page.device !== undefined;
  const scopeLabel = deviceSearch ? "기기 검색" : page.status === undefined ? "전체" : STATUS_LABELS[page.status];
  return (
    <div>
      <p>조회 범위 {scopeLabel}
        {" · 전체 "}{page.total}대 · 일치 {page.matched ?? page.total}대</p>
      <p role="status">응답 기준 시각 <time dateTime={page.asOf}>{page.asOf}</time>
        {" · "}{trustKst(page.asOf)} · 각 조회는 해당 시점의 집계입니다.</p>
      {deviceSearch && page.matched === 0 && <p role="status">일치하는 기기가 없습니다.</p>}
      {page.revision === null ? <p role="status">조직 신뢰 교체가 설정되지 않았습니다.</p> : <>
        <p>기준 번호 {page.revision}</p>
        {page.total > 0 && <TrustRolloutSummary page={page} />}
        {page.status !== undefined && page.matched === 0
          ? <p role="status">선택한 상태에 해당하는 기기가 없습니다.</p>
          : !deviceSearch && page.total === 0 && <p role="status">등록된 기기가 없습니다.</p>}
        <TrustRolloutRows page={page} />
      </>}
    </div>
  );
}

function TrustRolloutSummary({ page }: { page: TrustRolloutPage }) {
  const { counts, total } = page;
  const needsReport = counts.unreported + counts.stale + counts.suspended + counts.outage;

  return (
    <section className="mgmt-trust-rollout__summary" data-testid="trust-rollout-summary" aria-label="전체 기기 신뢰 교체 준비 현황">
      <p><strong>새 키 보고 {counts.target}대</strong>{" · "}<strong>추가 확인 {total - counts.target}대</strong></p>
      {total > counts.target && (
        <ul>
          {counts.previous > 0 && (
            <li><strong>이전 키 {counts.previous}대</strong> · 새 키 배포 상태와 이후 보고를 확인해 주세요.</li>
          )}
          {counts.unexpected > 0 && (
            <li><strong>다른 키 {counts.unexpected}대</strong> · 다른 키를 보고한 기기는 승인된 조직 등록 경로부터 다시 확인해 주세요.</li>
          )}
          {needsReport > 0 && (
            <li><strong>보고 확인 필요 {needsReport}대</strong> · 기기별 보고 누락·지연, 보고 정지 또는 수집 장애의 원인을 확인해 주세요.</li>
          )}
        </ul>
      )}
      <p>이전 키를 폐기하기 전에 새 키가 실제로 사용되는지 독립적으로 검증해 주세요.</p>
    </section>
  );
}

function TrustRolloutRows({ page }: { page: TrustRolloutPage }) {
  return (
    <div className="mgmt-trust-rollout__body">
      {page.items.length > 0 && (
        <ul className="mgmt-trust-rollout__rows" aria-label="기기별 신뢰 교체 보고">
          {page.items.map(row => (
            <li key={row.id} className="mgmt-trust-rollout__row" data-testid="trust-rollout-row"
              data-device-id={row.id} data-status={row.status}>
              <dl>
                <div>
                  <dt>기기 ID</dt>
                  <dd><bdi className="mgmt-trust-rollout__id">{row.id}</bdi></dd>
                </div>
                <div>
                  <dt>사업장 ID</dt>
                  <dd><bdi className="mgmt-trust-rollout__id">{row.site}</bdi></dd>
                </div>
                <div>
                  <dt>등록 세대</dt>
                  <dd>{row.generation}</dd>
                </div>
                <div>
                  <dt>상태</dt>
                  <dd className="mgmt-trust-rollout__status">{STATUS_LABELS[row.status]}</dd>
                </div>
                <div>
                  <dt>다음 확인</dt>
                  <dd>{trustRowAction(row.status)}</dd>
                </div>
                <div>
                  <dt>근거 수신 시각 (UTC)</dt>
                  <dd>{row.receivedAt
                    ? <><time dateTime={row.receivedAt}>{row.receivedAt}</time>
                      {" · "}{trustKst(row.receivedAt)}</>
                    : <span className="mgmt-trust-rollout__missing">
                      {row.status === "unreported" ? "수신 기록 없음" : "수신 시각 확인 불가"}
                    </span>}</dd>
                </div>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
