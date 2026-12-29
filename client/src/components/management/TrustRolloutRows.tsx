import type { TrustRolloutPage, TrustRolloutStatus } from "./trustRolloutTypes.ts";
import "./trustRollout.css";

const STATUS_ORDER = [
  "target", "previous", "unexpected", "unreported", "stale", "suspended", "outage",
] as const satisfies readonly TrustRolloutStatus[];

const STATUS_LABELS: Readonly<Record<TrustRolloutStatus, string>> = {
  target: "새 키 보고",
  previous: "이전 키 보고",
  unexpected: "다른 키 보고",
  unreported: "미확인",
  stale: "보고 오래됨",
  suspended: "보고 정지",
  outage: "수집 장애",
};

export function TrustRolloutRows({ page }: { page: TrustRolloutPage }) {
  if (page.revision === null) return null;
  return (
    <div className="mgmt-trust-rollout__body">
      <section className="mgmt-trust-rollout__counts" aria-label="상태별 기기 수">
        <dl>
          {STATUS_ORDER.map(status => (
            <div key={status} data-status={status}>
              <dt>{STATUS_LABELS[status]}</dt>
              <dd>{page.counts[status]}대</dd>
            </div>
          ))}
        </dl>
      </section>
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
