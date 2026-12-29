import type { AuditFilter, serviceAuditMetrics } from "./serviceAuditMetrics.ts";

export const RESULT_LABELS: Record<AuditFilter, string> = {
  all: "모든 결과",
  ok: "성공",
  errors: "오류 전체",
  denied: "거부",
  invalidQuery: "잘못된 조회 조건",
  cursorExpired: "페이지 만료",
};

const NO_MATCH: Record<AuditFilter, string> = {
  all: "선택한 작업 유형에 해당하는 요청이 없습니다.",
  ok: "선택 범위에서 성공한 요청이 없습니다.",
  errors: "선택 범위에서 오류가 발생한 요청이 없습니다.",
  denied: "선택한 오류가 발생한 작업이 없습니다.",
  invalidQuery: "선택한 오류가 발생한 작업이 없습니다.",
  cursorExpired: "선택한 오류가 발생한 작업이 없습니다.",
};

const RECOVERY: Partial<Record<AuditFilter, string>> = {
  denied: "허용된 사업장과 조회 권한을 확인하세요. 권한이 필요하면 조직 관리자에게 문의하세요.",
  invalidQuery: "조회 화면에서 사업장과 필터를 확인하고 조회 조건을 다시 선택하세요.",
  cursorExpired: "조회 화면에서 첫 페이지부터 다시 조회하세요.",
};

const COUNTS = [
  ["total", "전체 요청"],
  ["ok", "성공 요청"],
  ["errors", "오류 요청"],
  ["matched", "선택 결과 요청"],
] as const;
const formatCount = new Intl.NumberFormat("ko-KR");

export function ServiceAuditCounts({ metrics, filter, empty }: {
  metrics: ReturnType<typeof serviceAuditMetrics>;
  filter: AuditFilter;
  empty: boolean;
}) {
  return (
    <>
      <dl className="service-audit-counts" aria-label="요청 건수">
        {COUNTS.map(([key, label]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd data-testid={`service-audit-${key}`}>{formatCount.format(metrics[key])}</dd>
          </div>
        ))}
      </dl>
      {empty
        ? <p role="status">집계 범위에 해당하는 요청이 없습니다.</p>
        : metrics.rows.length === 0 && <p role="status">{NO_MATCH[filter]}</p>}
      {RECOVERY[filter] && <p>{RECOVERY[filter]}</p>}
    </>
  );
}
