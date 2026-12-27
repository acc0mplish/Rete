import { useId, useLayoutEffect, useRef, useState } from "react";
import type { SiteDiagnostic, SiteReviewAccess } from "./contracts.ts";
import { SiteReviewPanel } from "./SiteReviewPanel.tsx";
import "./diagnosticFilter.css";

const batchSize = 5;
const causeLabels = { "collection-outage": "수집 장애", "report-delay": "보고 지연" } as const;
type DiagnosticFilter = "all" | SiteDiagnostic["cause"];
const numbers = new Intl.NumberFormat("ko-KR");
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "short",
});

export function SiteDiagnostics({ entries, review, excludesSuspended }: {
  readonly entries: readonly SiteDiagnostic[];
  readonly review?: SiteReviewAccess;
  readonly excludesSuspended?: boolean;
}) {
  const [visible, setVisible] = useState(batchSize);
  const [filter, setFilter] = useState<DiagnosticFilter>("all");
  const [openSite, setOpenSite] = useState<string | null>(null);
  const reviewId = useId();
  const nextFocus = useRef<number | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const reviewInventory = review?.inventory;
  const filtered = filter === "all" ? entries : entries.filter(entry => entry.cause === filter);
  const displayed = filtered.slice(0, visible);
  const openSiteVisible = openSite === null || displayed.some(entry => entry.site.id === openSite);
  useLayoutEffect(() => { setOpenSite(null); }, [reviewInventory]);
  useLayoutEffect(() => {
    if (!openSiteVisible || !review) setOpenSite(null);
  }, [openSiteVisible, review]);
  useLayoutEffect(() => {
    if (nextFocus.current === null) return;
    (list.current?.children.item(nextFocus.current) as HTMLLIElement | null)?.focus();
    nextFocus.current = null;
  }, [visible]);

  const labelCounts = new Map<string, number>();
  const totals = {
    "collection-outage": { sites: 0, devices: 0 },
    "report-delay": { sites: 0, devices: 0 },
  };
  for (const entry of entries) {
    labelCounts.set(entry.site.label, (labelCounts.get(entry.site.label) ?? 0) + 1);
    totals[entry.cause].sites += 1;
    totals[entry.cause].devices += entry.affected;
  }
  const affected = totals["collection-outage"].devices + totals["report-delay"].devices;

  return (
    <details className="rm-site-diagnostics" data-testid="site-diagnostics" onToggle={event => {
      if (!event.currentTarget.open) setOpenSite(null);
    }}>
      <summary data-testid="toggle-diagnostics">
        <strong>사업장 진단</strong>
        <span>영향 사업장 {numbers.format(entries.length)}곳 · 영향 기기 {numbers.format(affected)}대</span>
      </summary>
      <div className="rm-site-diagnostics-body">
        <p>집계 기준 · 보고 상태 필터 제외{excludesSuspended && " · 관리 보고 정지 기기 제외"}</p>
        <div className="rm-diagnostic-totals">
          {(["collection-outage", "report-delay"] as const).map(cause => (
            <p key={cause}>{causeLabels[cause]} · 영향 사업장 {numbers.format(totals[cause].sites)}곳 · 영향 기기 {numbers.format(totals[cause].devices)}대</p>
          ))}
        </div>
        <label className="rm-diagnostic-filter">
          진단 원인
          <select data-testid="diagnostic-filter" value={filter} onChange={event => {
            const cause = event.currentTarget.value;
            setFilter(cause === "collection-outage" || cause === "report-delay" ? cause : "all");
            nextFocus.current = null;
            setOpenSite(null);
            setVisible(batchSize);
          }}>
            <option value="all">전체</option>
            <option value="collection-outage">{causeLabels["collection-outage"]}</option>
            <option value="report-delay">{causeLabels["report-delay"]}</option>
          </select>
        </label>
        {filter !== "all" && filtered.length === 0 && (
          <p role="status">{causeLabels[filter]}에 해당하는 사업장이 없습니다.</p>
        )}
        <ul ref={list} role="list">
          {displayed.map(entry => (
            <li key={entry.site.id} data-testid="diagnostic-site" data-site-id={entry.site.id} tabIndex={-1}>
              <strong>
                {entry.site.label}{(labelCounts.get(entry.site.label) ?? 0) > 1 && ` (${entry.site.id})`}
              </strong>
              <p>{causeLabels[entry.cause]} · 영향 기기 {numbers.format(entry.affected)}대</p>
              {entry.cause === "collection-outage" ? (
                <>
                  <p>최근 확인 {entry.lastConfirmedAt
                    ? <time dateTime={entry.lastConfirmedAt} title={entry.lastConfirmedAt}>{timestamps.format(new Date(entry.lastConfirmedAt))} (KST)</time>
                    : "기록 없음"}</p>
                  <p>수집 상태와 최근 확인 시각을 운영 담당자에게 확인하세요.</p>
                </>
              ) : (
                <>
                  <p>보고 지연 {numbers.format(entry.delayed)}대 · 장기 미보고 {numbers.format(entry.longUnreported)}대 · 최초 미보고 {numbers.format(entry.neverReported)}대</p>
                  <p>개별 클라이언트의 마지막 보고 시각과 최근 보고 기록을 확인하세요.</p>
                </>
              )}
              {review && <>
                <button type="button" data-testid="open-site-review" aria-expanded={openSite === entry.site.id}
                  aria-controls={openSite === entry.site.id ? reviewId : undefined}
                  aria-label={`${entry.site.label} (${entry.site.id}) 사업장 전체 확인`}
                  onClick={() => setOpenSite(site => site === entry.site.id ? null : entry.site.id)}>
                  사업장 전체 확인
                </button>
                {openSite === entry.site.id && <SiteReviewPanel site={entry.site} id={reviewId} access={review} />}
              </>}
            </li>
          ))}
        </ul>
        {visible < filtered.length && (
          <button type="button" data-testid="more-diagnostics" onClick={() => {
            nextFocus.current = visible;
            setVisible(visible + batchSize);
          }}>사업장 더 보기</button>
        )}
      </div>
    </details>
  );
}
