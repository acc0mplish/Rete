import { useId } from "react";
import { memberNameHint } from "./memberNameHint.ts";
import "./memberName.css";

export function MemberNameField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const hintId = useId();
  return (
    <div className="rm-member-name">
      <label>
        표시 이름 (부분 일치)
        <input type="search" data-testid="member-scopes-name" autoComplete="off" maxLength={80}
          aria-describedby={hintId} value={value} onChange={event => onChange(event.currentTarget.value)} />
      </label>
      <small id={hintId}>{memberNameHint}</small>
    </div>
  );
}
