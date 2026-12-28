import { useLayoutEffect, useRef, useState } from "react";
import type { Assignment, AssignmentField, DeviceRow } from "./contracts.ts";
import { GroupImpact, type GroupImpactAccess } from "./GroupImpact.tsx";
import { formatDeviceTags, tagChange } from "./tags.ts";
import { useImeForm } from "./useImeForm.ts";
import "./assignment.css";

const labels: Record<AssignmentField, string> = { alias: "별칭", group: "그룹", owner: "담당자" };

function current(row: DeviceRow, field: AssignmentField) {
  return field === "group" ? row.group?.label ?? null : row[field];
}

export function AssignmentEditor({ rows, bulk, checking, onSave, groupImpact }: {
  rows: readonly DeviceRow[];
  bulk: boolean;
  checking: boolean;
  onSave: (assignment: Assignment) => void;
  groupImpact?: GroupImpactAccess;
}) {
  const imeForm = useImeForm();
  const [draft, setDraft] = useState<(Partial<Record<AssignmentField, string | null>> & { tags?: string }) | null>(null);
  const [review, setReview] = useState<Assignment | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const open = draft !== null;
  useLayoutEffect(() => {
    if (open) heading.current?.focus();
  }, [open, review]);

  const first = rows[0];
  const eligible = first && rows.length <= 100 &&
    rows.every(row => row.site.id === first.site.id && row.editVersion);
  if (!open || !eligible) return <button className="rm-assignment-button" ref={trigger} type="button" disabled={checking || !eligible}
    data-testid={bulk ? "bulk-edit" : "edit-device"}
    onClick={() => setDraft(bulk ? {} : {
      alias: first.alias, group: first.group?.label ?? null, owner: first.owner, tags: first.tags?.join(", ") ?? "",
    })}>
    {bulk ? "선택 기기 분류" : "분류 편집"}
  </button>;

  const fields: readonly AssignmentField[] = bulk ? ["group", "owner"] : ["alias", "group", "owner"];
  const changes: Partial<Record<AssignmentField, string | null>> & { tags?: string[] } = {};
  let invalid = false;
  for (const field of fields) {
    const raw = draft[field];
    if (raw === undefined) continue;
    const value = raw?.trim().normalize("NFC") || null;
    if (raw && (/[\p{Cc}\p{Cs}]/u.test(raw) || [...(value ?? "")].length > 64)) invalid = true;
    if (bulk || value !== current(first, field)) changes[field] = value;
  }
  const tags = tagChange(draft.tags, bulk ? undefined : first.tags ?? []);
  if (tags) changes.tags = tags;
  const canReview = !invalid && tags !== null && Object.keys(changes).length > 0;

  return <form className="rm-assignment" {...imeForm} onSubmit={event => {
    event.preventDefault();
    if (checking) return;
    if (review) onSave(review);
    else if (canReview) {
      setReview({ targets: rows.map(row => ({ id: row.id, editVersion: row.editVersion! })), changes });
    }
  }}>
    <h4 ref={heading} tabIndex={-1}>{review ? "분류 변경 확인" : "기기 분류 편집"}</h4>
    <p>{first.site.label} · {rows.length}대</p>
    {review ? <ul>
      {rows.map(row => <li key={row.id}>
        <strong>{row.name} ({row.id})</strong>
        <ul>
          {fields.filter(field => Object.hasOwn(review.changes, field)).map(field => (
            <li key={field}>{labels[field]} · {current(row, field) ?? "미지정"} → {review.changes[field] ?? "미지정"}</li>
          ))}
          {review.changes.tags && <li>
            태그 {review.changes.tags.length ? "전체 교체" : "전체 해제"} · {formatDeviceTags(row.tags)} → {formatDeviceTags(review.changes.tags)}
          </li>}
        </ul>
      </li>)}
    </ul> : <>
      <p>빈 값으로 저장하면 지정을 해제합니다. 담당자는 표시용입니다.</p>
      {fields.map(field => <div className="rm-assignment-field" key={field}>
        {bulk && <label>
          <input type="checkbox" checked={Object.hasOwn(draft, field)} onChange={event => {
            const next = { ...draft };
            if (event.currentTarget.checked) next[field] = "";
            else delete next[field];
            setDraft(next);
          }} />
          {labels[field]} 변경
        </label>}
        <label>{labels[field]}
          <input type="text" data-testid={`edit-${field}`} value={draft[field] ?? ""}
            disabled={bulk && !Object.hasOwn(draft, field)}
            onChange={event => setDraft({ ...draft, [field]: event.currentTarget.value })} />
        </label>
      </div>)}
      <div className="rm-assignment-field">
        {bulk && <label>
          <input type="checkbox" checked={draft.tags !== undefined} onChange={event => {
            const next = { ...draft };
            if (event.currentTarget.checked) next.tags = "";
            else delete next.tags;
            setDraft(next);
          }} />
          태그 변경
        </label>}
        <label>태그 (쉼표로 구분)
          <input type="text" data-testid="edit-tags" value={draft.tags ?? ""}
            disabled={bulk && draft.tags === undefined} aria-invalid={tags === null}
            onChange={event => setDraft({ ...draft, tags: event.currentTarget.value })} />
        </label>
        {tags === null && <p role="alert">태그는 중복 없이 최대 10개, 각각 1~32자입니다. 빈 항목과 제어 문자는 사용할 수 없습니다.</p>}
      </div>
      {invalid && <p role="alert">양끝 공백을 제외하고 최대 64자까지 입력하세요. 제어 문자는 사용할 수 없습니다.</p>}
    </>}
    {groupImpact && !checking && review && review.changes.group !== undefined &&
      <GroupImpact {...groupImpact} rows={rows} group={review.changes.group} targets={review.targets} />}
    <div className="rm-assignment-actions">
      <button type="button" data-testid="cancel-changes" onClick={() => {
        setDraft(null);
        setReview(null);
        requestAnimationFrame(() => trigger.current?.focus());
      }}>취소</button>
      {review ? <button key="confirm" type="submit" data-testid="confirm-changes" disabled={checking}>변경 저장</button>
        : <button key="review" type="submit" data-testid="review-changes"
          disabled={checking || !canReview}>변경 확인</button>}
    </div>
  </form>;
}
