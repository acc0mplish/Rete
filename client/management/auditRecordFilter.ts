import type { AuditPreview } from "./auditPreview.ts";

export type AuditRow = AuditPreview["rows"][number];
export const auditFilterFields = ["event", "module", "reason"] as const;
export type AuditFilterField = typeof auditFilterFields[number];
export type AuditRecordFilters = Readonly<Record<AuditFilterField, string>>;
export const ALL_AUDIT_VALUES = "*";
export const defaultAuditFilters: AuditRecordFilters = {
  event: ALL_AUDIT_VALUES, module: ALL_AUDIT_VALUES, reason: ALL_AUDIT_VALUES,
};

export const auditCategories = [
  { value: "session", label: "세션" },
  { value: "file", label: "파일 사용 요약" },
  { value: "port", label: "포트 사용 요약" },
  { value: "security", label: "보안 경보" },
] as const;

export function auditRecordCategory(row: AuditRow): typeof auditCategories[number]["value"] | undefined {
  const { event, module } = row;
  switch (event) {
    case 0:
    case 1:
      return "session";
    case 8:
      if (module === "files.manager") return "file";
      if (module === "net.port-forward") return "port";
      return undefined;
    case 2:
    case 6:
    case 9:
      return "security";
    case 7:
      return auditEventDescription(row) === undefined ? undefined : "security";
  }
}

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

export function filterAuditRecords(rows: AuditPreview["rows"], filters: AuditRecordFilters, category = ALL_AUDIT_VALUES) {
  return rows.filter(row => (category === ALL_AUDIT_VALUES || auditRecordCategory(row) === category) &&
    auditFilterFields.every(field => filters[field] === ALL_AUDIT_VALUES || String(row[field]) === filters[field]));
}
