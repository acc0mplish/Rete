import { useLayoutEffect, useRef, useState } from "react";
import type { SiteDiagnostic } from "./contracts.ts";

const batchSize = 5;
const numbers = new Intl.NumberFormat("ko-KR");
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "short",
});

export function SiteDiagnostics({ entries }: { readonly entries: readonly SiteDiagnostic[] }) {
  const [visible, setVisible] = useState(batchSize);
  const nextFocus = useRef<number | null>(null);
  const list = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    if (nextFocus.current === null) return;
    (list.current?.children.item(nextFocus.current) as HTMLLIElement | null)?.focus();
    nextFocus.current = null;
  }, [visible]);

  const labelCounts = new Map<string, number>();
  let affected = 0;
  for (const entry of entries) {
    labelCounts.set(entry.site.label, (labelCounts.get(entry.site.label) ?? 0) + 1);
    affected += entry.affected;
  }

  return (
    <details className="rm-site-diagnostics" data-testid="site-diagnostics">
      <summary data-testid="toggle-diagnostics">
        <strong>사업장 진단</strong>
        <span>영향 사업장 {numbers.format(entries.length)}곳 · 영향 기기 {numbers.format(affected)}대</span>
      </summary>
      <div className="rm-site-diagnostics-body">
        <p>집계 기준 · 보고 상태 필터 제외</p>
        <ul ref={list} role="list">
          {entries.slice(0, visible).map(entry => (
            <li key={entry.site.id} data-testid="diagnostic-site" data-site-id={entry.site.id} tabIndex={-1}>
              <strong>
                {entry.site.label}{(labelCounts.get(entry.site.label) ?? 0) > 1 && ` (${entry.site.id})`}
              </strong>
              <p>{entry.cause === "collection-outage" ? "수집 장애" : "보고 지연"} · 영향 기기 {numbers.format(entry.affected)}대</p>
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
            </li>
          ))}
        </ul>
        {visible < entries.length && (
          <button type="button" data-testid="more-diagnostics" onClick={() => {
            nextFocus.current = visible;
            setVisible(visible + batchSize);
          }}>사업장 더 보기</button>
        )}
      </div>
    </details>
  );
}
