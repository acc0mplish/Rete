import { useId, useState } from "react";
import type { Option, SiteReviewQueueItem } from "./contracts.ts";
import type { QueueAge } from "./queueAge.ts";
import { queueAgeSource } from "./queueAgeSource.ts";
import "./queueAgePanel.css";

const PAGE_SIZE = 10;
const REVIEW_MINUTES = 15;
const PRIORITY_MINUTES = 60;
const CAUSES = {
  "collection-outage": "수집 장애",
  "report-delay": "보고 지연",
} as const satisfies Record<SiteReviewQueueItem["cause"], string>;
const time = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const number = new Intl.NumberFormat("ko-KR");

export function QueueAgePanel({ rows, sites, onOpen, shared = false }: {
  rows: readonly QueueAge[];
  sites: ReadonlyMap<string, Option>;
  onOpen: (site: Option) => void;
  shared?: boolean;
}) {
  const heading = useId();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const eligible = rows.filter(({ minutes }) => minutes >= REVIEW_MINUTES);
  const priority = eligible.filter(({ minutes }) => minutes >= PRIORITY_MINUTES);
  const affected = (entries: readonly QueueAge[]) =>
    number.format(entries.reduce((total, { item }) => total + item.affected, 0));

  return <section className="queue-age" data-testid="queue-age" aria-labelledby={heading}>
    <h3 id={heading}>미확인 사업장 경과</h3>
    <p>대기열 필터와 관계없이 전체 미확인 사업장을 기준으로 집계합니다.
      15분 이상은 점검 권장, 60분 이상은 우선 점검입니다.</p>
    <p>{queueAgeSource(shared)} 기준으로 첫 관측부터 서버 집계 시각까지의 경과입니다.
      실제 장애 시작 시각을 뜻하지 않습니다.
      관측 공백이 3분을 초과하거나 진단 근거가 바뀌면 관측 시작을 초기화합니다.</p>
    <p data-testid="queue-age-summary" role="status" aria-atomic="true">
      15분 이상 {number.format(eligible.length)}곳 · 영향 기기 {affected(eligible)}대
      <br />
      그중 60분 이상 {number.format(priority.length)}곳 · 영향 기기 {affected(priority)}대
    </p>
    {eligible.length > 0 && <ol className="queue-age__rows">
      {eligible.slice(0, limit).map(({ item, minutes, since }) => {
        const site = sites.get(item.siteId);
        const title = site?.label ?? "이름 없는 사업장";
        const isPriority = minutes >= PRIORITY_MINUTES;
        return <li key={item.siteId} data-testid="queue-age-row">
          <div>
            <h4>{title}</h4>
            <p><strong className={isPriority ? "queue-age__priority" : undefined}>
              {isPriority ? "우선 점검" : "점검 권장"}
            </strong> · {number.format(minutes)}분</p>
            <p>관측 시작 <time dateTime={since}>{time.format(new Date(since))} KST</time></p>
            <p>{CAUSES[item.cause]} · 영향 기기 {number.format(item.affected)}대</p>
          </div>
          <button type="button" className="org-button" data-testid="queue-age-open" disabled={!site}
            aria-label={`${title} 전체 진단 열기`} onClick={() => { if (site) onOpen(site); }}>
            전체 진단 열기
          </button>
        </li>;
      })}
    </ol>}
    {eligible.length > limit && <button type="button" className="org-button" data-testid="queue-age-more"
      onClick={() => setLimit(value => value + PAGE_SIZE)}>더 보기</button>}
  </section>;
}
