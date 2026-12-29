import { useId, useState } from "react";
import type { Option, SiteReviewQueueItem } from "./contracts.ts";
import { alertImpact, type QueueAlert } from "./queueChanges.ts";
import "./queueAlerts.css";

const PAGE_SIZE = 10;
const CAUSES = {
  "collection-outage": "수집 장애",
  "report-delay": "보고 지연",
} as const satisfies Record<SiteReviewQueueItem["cause"], string>;
const FILTERS = [
  { cause: "all", id: "all", label: "전체" },
  { cause: "report-delay", id: "delay", label: CAUSES["report-delay"] },
  { cause: "collection-outage", id: "outage", label: CAUSES["collection-outage"] },
] as const;
export type QueueAlertSelection = {
  cause: (typeof FILTERS)[number]["cause"];
  limit: number;
};
export const INITIAL_ALERT_SELECTION: QueueAlertSelection = { cause: "all", limit: PAGE_SIZE };
const time = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const number = new Intl.NumberFormat("ko-KR");

export function QueueAlerts({ alerts, sites, onOpen, onReset, baselineAt, currentCount, selection }: {
  alerts: readonly QueueAlert[];
  sites: ReadonlyMap<string, Option>;
  onOpen: (site: Option) => void;
  onReset: () => void;
  baselineAt: string;
  currentCount?: number;
  selection?: { value: QueueAlertSelection; onChange: (value: QueueAlertSelection) => void };
}) {
  const heading = useId();
  const [localSelection, setLocalSelection] = useState(INITIAL_ALERT_SELECTION);
  const { cause, limit } = selection?.value ?? localSelection;
  const setSelection = selection?.onChange ?? setLocalSelection;
  const { rows, totals } = alertImpact(alerts, sites);
  const added = rows.filter(({ alert }) => alert.kind === "added").length;
  const matching = cause === "all" ? rows : rows.filter(({ alert }) => alert.item.cause === cause);

  return <section className="queue-alerts" data-testid="queue-alerts" aria-labelledby={heading}>
    <h3 id={heading}>미확인 사업장 변경 알림</h3>
    <p>기준 시각 <time dateTime={baselineAt}>{time.format(new Date(baselineAt))} KST</time></p>
    <p>대기열 필터와 관계없이 이 기준 시각에 조회한 전체 대기열과 비교합니다.</p>
    <p role="status" aria-atomic="true">
      {currentCount !== undefined && <>현재 미확인 {number.format(currentCount)}곳 · </>}
      기준 대비 신규 {number.format(added)}곳 · 변경 {number.format(rows.length - added)}곳
    </p>
    <p>비교 기준을 갱신해도 서버의 장애 확인 상태는 그대로입니다.</p>
    <button type="button" className="org-button" data-testid="queue-alert-reset"
      onClick={() => { setSelection(INITIAL_ALERT_SELECTION); onReset(); }}>비교 기준 갱신</button>
    <p>변경 알림 기준으로 집계합니다. 같은 중계 장애나 기기 복구를 뜻하지 않습니다.</p>
    <div className="queue-alerts__filters" role="group" aria-label="변경 알림 원인">
      {FILTERS.map(filter => {
        const { count, affected } = totals[filter.cause];
        return <button key={filter.id} type="button" className="org-button"
          data-testid={`queue-alert-filter-${filter.id}`} aria-pressed={cause === filter.cause}
          onClick={() => {
            if (cause !== filter.cause) setSelection({ cause: filter.cause, limit: PAGE_SIZE });
          }}>
          {filter.label} · {number.format(count)}곳 · {number.format(affected)}대
        </button>;
      })}
    </div>
    {matching.length === 0 && <p role="status">선택한 필터에 해당하는 변경 알림이 없습니다.</p>}
    {matching.length > 0 && <ul className="queue-alerts__rows">
      {matching.slice(0, limit).map(({ alert, site }) => {
        const { item, kind } = alert;
        return <li key={item.siteId} data-testid="queue-alert-row" data-site-id={item.siteId}>
          <div>
            <h4>{site.label}</h4>
            <p>{kind === "added" ? "신규" : "변경"} · {CAUSES[item.cause]} · 영향 기기 {number.format(item.affected)}대</p>
            {alert.kind === "changed" && <QueueAlertImpact {...alert} />}
          </div>
          <button type="button" className="org-button" data-testid="queue-alert-open"
            aria-label={`${site.label} 전체 진단 열기`} onClick={() => onOpen(site)}>전체 진단 열기</button>
        </li>;
      })}
    </ul>}
    {matching.length > limit && <button type="button" className="org-button" data-testid="queue-alert-more"
      onClick={() => setSelection({ cause, limit: limit + PAGE_SIZE })}>더 보기</button>}
  </section>;
}

function QueueAlertImpact({ item, previous }: Extract<QueueAlert, { kind: "changed" }>) {
  const difference = item.affected - previous.affected;
  const change = difference > 0 ? "증가" : difference < 0 ? "감소" : "대수 동일";

  return <p data-testid="queue-alert-impact">
    기준 {CAUSES[previous.cause]} · 영향 기기 {number.format(previous.affected)}대
    {" → "}현재 {CAUSES[item.cause]} · 영향 기기 {number.format(item.affected)}대
    {" · "}{change}
    {difference === 0 && previous.cause === item.cause && " · 진단 근거 변경"}
    {difference < 0 && ". 대수 감소만으로 복구를 판단할 수 없습니다"}
    {". 영향 기기가 동일한지는 알 수 없습니다."}
  </p>;
}
