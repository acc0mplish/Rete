import { useState } from "react";
import type { AuditPreview } from "../../../management/auditPreview.ts";
import {
  ALL_AUDIT_VALUES, auditCategories, auditEventDescription, auditFilterFields, auditFilterOptions, defaultAuditFilters,
  filterAuditRecords,
} from "../../../management/auditRecordFilter.ts";
import "./auditSearch.css";

const filterLabels = { event: "유형", module: "모듈", reason: "사유" } as const;
const fields = [
  ["source", "출처"], ["sequence", "순번"], ["receivedAt", "수신 시각 (ms)"],
  ["timestamp", "기록 시각"], ["event", "이벤트"], ["module", "모듈"], ["reason", "사유"],
] as const;

export function AuditRowSearch({ rows, disabled }: { rows: AuditPreview["rows"]; disabled: boolean }) {
  const [filters, setFilters] = useState(defaultAuditFilters);
  const [category, setCategory] = useState(ALL_AUDIT_VALUES);
  const visible = filterAuditRecords(rows, filters, category);
  return (
    <>
      {rows.length > 0 && (
        <div className="audit-search-filters" role="group" aria-label="미리보기 필터">
          <label>분류
            <select data-testid="audit-category" value={category} disabled={disabled}
              onChange={event => setCategory(event.currentTarget.value)}>
              <option value={ALL_AUDIT_VALUES}>전체</option>
              {auditCategories.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {auditFilterFields.map(field => (
            <label key={field}>
              {filterLabels[field]}
              <select value={filters[field]} disabled={disabled} onChange={event => {
                const value = event.currentTarget.value;
                setFilters(previous => ({ ...previous, [field]: value }));
              }}>
                <option value={ALL_AUDIT_VALUES}>전체</option>
                {auditFilterOptions(rows, field).map(({ value, label }) =>
                  <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
          ))}
        </div>
      )}
      <p role="status">
        {`미리보기 전체 ${rows.length}건 · 필터 결과 ${visible.length}건`}
        {rows.length === 0 ? " · 감사 기록이 없습니다."
          : visible.length === 0 ? " · 필터에 맞는 감사 기록이 없습니다." : ""}
      </p>
      <ul data-testid="audit-preview-rows" className="audit-export-rows" aria-label="감사 기록 미리보기">
        {visible.map(row => <li key={row.sequence}>
          <dl>{fields.map(([field, label]) => {
            const description = field === "event" ? auditEventDescription(row) : undefined;
            return <div key={field}>
              <dt>{label}{description && <span className="audit-search-event">{description}</span>}</dt>
              <dd>{row[field] === "" ? "없음" : row[field]}</dd>
            </div>;
          })}</dl>
        </li>)}
      </ul>
    </>
  );
}
