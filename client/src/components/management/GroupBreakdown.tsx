import { useId, useState } from "react";
import type { GroupBreakdownRow, GroupBrowseFilter, GroupOption } from "./contracts.ts";
import { groupAttention } from "./groupAttention.ts";
import { GroupPolicySummary } from "./GroupPolicySummary.tsx";
import "./groupBreakdown.css";

export const REPORTS = [
  ["suspended", "보고 정지"], ["outage", "사업장 보고 장애"], ["pending", "보고 시각 확인 대기"],
  ["never", "첫 보고 없음"], ["delayed", "보고 지연"], ["longUnreported", "장기 미보고"], ["normal", "정상 보고"],
] as const;
const PAGE_SIZE = 10;
const formatCount = new Intl.NumberFormat("ko-KR");

export function GroupBreakdown({ rows, groups, onBrowse, canBrowseUnassigned, canBrowsePolicy }: {
  rows: readonly GroupBreakdownRow[];
  groups: readonly GroupOption[];
  onBrowse?: (groupId: string | null, filter?: GroupBrowseFilter) => void;
  canBrowseUnassigned: boolean;
  canBrowsePolicy?: boolean;
}) {
  const heading = useId();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const labels = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const group of groups) {
    const label = group.label.trim() || group.id;
    labels.set(group.id, label);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  const ranked = rows.map(row => ({ row, attention: groupAttention(row.reports) }));
  ranked.sort((left, right) => {
    if (left.row.groupId === null) return right.row.groupId === null ? 0 : -1;
    if (right.row.groupId === null) return 1;
    return right.attention - left.attention;
  });

  return (
    <section className="rm-group-breakdown" data-testid="group-breakdown" aria-labelledby={heading}>
      <h3 id={heading}>그룹별 보고 상태 비교</h3>
      {rows.length === 0 && <p>비교할 활성 등록 기기가 없습니다.</p>}
      {rows.length > 0 && <ul>
        {ranked.slice(0, limit).map(({ row }) => {
          const { groupId } = row;
          const label = groupId === null ? "미분류" : labels.get(groupId) ?? groupId;
          const displayLabel = groupId !== null && (label === "미분류" || (counts.get(label) ?? 0) > 1)
            ? `${label} (${groupId})` : label;
          return (
            <li key={groupId ?? "unassigned"} data-testid="group-breakdown-row">
              <h4>{displayLabel}</h4>
              <dl>
                <div><dt>활성 등록 기기</dt><dd>{formatCount.format(row.total)}</dd></div>
                {REPORTS.map(([key, name]) => (
                  <div key={key}><dt>{name}</dt><dd>{formatCount.format(row.reports[key])}</dd></div>
                ))}
                <div><dt>정상 보고 중 목표 미달</dt><dd>{formatCount.format(row.versions.below)}</dd></div>
              </dl>
              {row.policyCounts && <GroupPolicySummary counts={row.policyCounts}
                onBrowse={canBrowsePolicy === true && onBrowse && (groupId !== null || canBrowseUnassigned)
                  ? policyReport => groupId === null
                    ? onBrowse(null, { policyReport, assignmentGap: "group" })
                    : onBrowse(groupId, { policyReport })
                  : undefined} />}
              {onBrowse && (groupId !== null || canBrowseUnassigned) &&
                <button type="button" className="org-button" data-testid="group-breakdown-browse"
                  aria-label={`${displayLabel} 기기 보기`}
                  onClick={() => groupId === null ? onBrowse(null, { assignmentGap: "group" }) : onBrowse(groupId)}>
                  기기 보기
                </button>}
            </li>
          );
        })}
      </ul>}
      {limit < rows.length && <button type="button" className="org-button"
        data-testid="group-breakdown-more" onClick={() => setLimit(current => current + PAGE_SIZE)}>더 보기</button>}
    </section>
  );
}
