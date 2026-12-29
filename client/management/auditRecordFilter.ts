import type { AuditPreview } from "./auditPreview.ts";

export type AuditRow = AuditPreview["rows"][number];
export const auditFilterFields = ["event", "module", "reason"] as const;
export type AuditFilterField = typeof auditFilterFields[number];
export type AuditRecordFilters = Readonly<Record<AuditFilterField, string>>;
export const ALL_AUDIT_VALUES = "*";
export const defaultAuditFilters: AuditRecordFilters = {
  event: ALL_AUDIT_VALUES, module: ALL_AUDIT_VALUES, reason: ALL_AUDIT_VALUES,
};

// AuditEventValue, re-exported by crates/rete-audit/src/lib.rs.
const eventLabels: Readonly<Partial<Record<number, string>>> = {
  0: "세션 시작",
  1: "세션 종료",
  2: "모듈 거부",
  3: "정책 적용",
  4: "모듈 활성화",
  5: "모듈 비활성화",
  6: "비상 접근",
  7: "제품 사용 권한 오류",
  8: "파일 및 포트 사용 집계",
  9: "미확인 연결 협상",
};

export function auditEventDescription({ event, module, reason }: AuditRow): string | undefined {
  if (event === 7 && (module !== "ui.branding" || (reason !== 6 && reason !== 7))) return undefined;
  return eventLabels[event];
}

export function auditFilterOptions(rows: AuditPreview["rows"], field: AuditFilterField) {
  const labels = new Map<string, string>();
  for (const row of rows) {
    const value = String(row[field]);
    const description = field === "event" ? auditEventDescription(row) : undefined;
    const label = description ? `${value} · ${description}` : value;
    labels.set(value, value === "" || (field === "reason" && value === "255") ? "없음" : label);
  }
  return Array.from(labels, ([value, label]) => ({ value, label }));
}

export function filterAuditRecords(rows: AuditPreview["rows"], filters: AuditRecordFilters) {
  return rows.filter(row => auditFilterFields.every(field =>
    filters[field] === ALL_AUDIT_VALUES || String(row[field]) === filters[field]));
}
