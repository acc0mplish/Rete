import { useId, useState } from "react";
import type { Option, SiteReviewQueueItem } from "./contracts.ts";
import type { QueueAlert } from "./queueChanges.ts";
import "./queueAlerts.css";

const PAGE_SIZE = 10;
const CAUSES = {
  "collection-outage": "수집 장애",
  "report-delay": "보고 지연",
} as const satisfies Record<SiteReviewQueueItem["cause"], string>;
const time = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const number = new Intl.NumberFormat("ko-KR");

export function QueueAlerts({ alerts, sites, onOpen, onReset, baselineAt, currentCount }: {
  alerts: readonly QueueAlert[];
  sites: ReadonlyMap<string, Option>;
  onOpen: (site: Option) => void;
  onReset: () => void;
  baselineAt: string;
  currentCount?: number;
}) {
  const heading = useId();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const rows = alerts.flatMap(alert => {
    const site = sites.get(alert.item.siteId);
    return site ? [{ alert, site }] : [];
  });
  const added = rows.filter(({ alert }) => alert.kind === "added").length;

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
      onClick={() => { setLimit(PAGE_SIZE); onReset(); }}>비교 기준 갱신</button>
    {rows.length > 0 && <ul className="queue-alerts__rows">
      {rows.slice(0, limit).map(({ alert, site }) => {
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
    {rows.length > limit && <button type="button" className="org-button" data-testid="queue-alert-more"
      onClick={() => setLimit(value => value + PAGE_SIZE)}>더 보기</button>}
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
