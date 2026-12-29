import type { ServiceAuditSummary as Summary, ServiceAuditSummaryItem } from "./contracts.ts";

export const ACTION_LABELS: Record<ServiceAuditSummaryItem["action"], string> = {
  "inventory:read": "기기 목록 조회",
  "report-watches:read": "보고 작업 조회",
  "policy-evidence:read": "정책 근거 조회",
};
const METRICS = [
  ["ok", "성공"],
  ["denied", "거부"],
  ["invalidQuery", "잘못된 조회 조건"],
  ["cursorExpired", "페이지 만료"],
  ["returnedCount", "반환 행 합계"],
] as const;
const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const formatCount = new Intl.NumberFormat("ko-KR");

export type ActionFilter = "all" | ServiceAuditSummaryItem["action"];

export const RESULT_LABELS = {
  all: "모든 결과",
  denied: "거부",
  invalidQuery: "잘못된 조회 조건",
  cursorExpired: "페이지 만료",
} as const;
export type ResultFilter = keyof typeof RESULT_LABELS;

function AuditTime({ value }: { value: string }) {
  return <time dateTime={value}>{formatTime.format(new Date(value))} KST</time>;
}

export function ServiceAuditResults({ summary, filter = "all", action = "all" }: {
  summary: Summary;
  filter?: ResultFilter;
  action?: ActionFilter;
}) {
  const empty = summary.items.every(row => row.lastAt === null);
  const rows = summary.items.filter(row =>
    (action === "all" || (row.action === action && row.lastAt !== null)) &&
    (filter === "all" || row[filter] > 0));
  const noMatch = action === "all" ? "선택한 오류가 발생한 작업이 없습니다." : "선택한 필터에 해당하는 요청이 없습니다.";
  return (
    <>
      <p>집계 기간 <AuditTime value={summary.from} /> 초과 ~ <AuditTime value={summary.asOf} /> 이하</p>
      {empty && <p role="status">집계 범위에 해당하는 요청이 없습니다.</p>}
      {!empty && rows.length === 0 && <p role="status">{noMatch}</p>}
      <ul className="service-audit-rows">
        {rows.map(row => (
          <li key={row.action} className="service-audit-row" data-testid="service-audit-row">
            <h3>{ACTION_LABELS[row.action]}</h3>
            <dl>
              {METRICS.map(([metric, label]) => (
                <div key={metric}><dt>{label}</dt><dd>{formatCount.format(row[metric])}</dd></div>
              ))}
              <div><dt>마지막 요청</dt><dd>{row.lastAt ? <AuditTime value={row.lastAt} /> : "없음"}</dd></div>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}
