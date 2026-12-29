import type { TrustRolloutPage, TrustRolloutStatus } from "./trustRolloutTypes.ts";
import { TRUST_ROLLOUT_STATUSES } from "./trustRolloutTypes.ts";

const STATUS_LABELS: Readonly<Record<TrustRolloutStatus, string>> = {
  target: "새 키 보고",
  previous: "이전 키 보고",
  unexpected: "다른 키 보고",
  unreported: "미확인",
  stale: "보고 오래됨",
  suspended: "보고 정지",
  outage: "수집 장애",
};

export function TrustRolloutFilters({ counts, selected, disabled, onSelect }: {
  counts: TrustRolloutPage["counts"] | undefined;
  selected: TrustRolloutStatus | undefined;
  disabled: boolean;
  onSelect: (status: TrustRolloutStatus | undefined) => void;
}) {
  return (
    <div className="mgmt-trust-rollout__counts" role="group" aria-label="기기 상태 필터">
      <button type="button" className="org-button" data-testid="trust-rollout-filter-all"
        aria-pressed={selected === undefined} disabled={disabled} onClick={() => onSelect(undefined)}>
        전체
      </button>
      {TRUST_ROLLOUT_STATUSES.map(status => (
        <button key={status} type="button" className="org-button" data-testid={`trust-rollout-filter-${status}`}
          aria-pressed={selected === status} disabled={disabled} onClick={() => onSelect(status)}>
          {STATUS_LABELS[status]}{counts && ` · ${counts[status]}대`}
        </button>
      ))}
    </div>
  );
}

export function TrustRolloutResults({ page }: { page: TrustRolloutPage }) {
  return (
    <div>
      <p>조회 범위 {page.status === undefined ? "전체" : STATUS_LABELS[page.status]}
        {" · 전체 "}{page.total}대 · 일치 {page.matched ?? page.total}대</p>
      <p role="status">응답 기준 시각 <time dateTime={page.asOf}>{page.asOf}</time> · 각 조회는 해당 시점의 집계입니다.</p>
      {page.revision === null ? <p role="status">조직 신뢰 교체가 설정되지 않았습니다.</p> : <>
        <p>기준 번호 {page.revision}</p>
        {page.status !== undefined && page.matched === 0
          ? <p role="status">선택한 상태에 해당하는 기기가 없습니다.</p>
          : page.total === 0 && <p role="status">등록된 기기가 없습니다.</p>}
        <TrustRolloutRows page={page} />
        {page.counts.unexpected > 0 && <p>다른 키를 보고한 기기는 승인된 조직 등록 경로부터 다시 확인해 주세요.</p>}
      </>}
    </div>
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
                  <dt>근거 수신 시각 (UTC)</dt>
                  <dd>{row.receivedAt
                    ? <time dateTime={row.receivedAt}>{row.receivedAt}</time>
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
