import { useId } from "react";
import { OS_LABELS } from "./contracts.ts";
import type { FollowupRow } from "./rolloutFollowup.ts";

function stageLabel({ os, arch, target, stage }: FollowupRow) {
  const label = stage === 0 ? "시험군" : `후속 ${stage}단계`;
  return `${label} · ${OS_LABELS[os]} · 보고 도구 ${arch} · 목표 ${target}`;
}

export function RolloutStageFilter({ stages, value, onChange }: {
  stages: ReadonlyMap<string, readonly FollowupRow[]>;
  value: string;
  onChange: (value: string) => void;
}) {
  const labelId = useId();
  const descriptionId = useId();
  const selected = value ? stages.get(value)?.[0] : undefined;
  return <label>
    <span id={labelId}>최초 그룹과 단계</span>
    <select data-testid="rollout-stage-filter" value={value}
      aria-labelledby={labelId} aria-describedby={selected ? descriptionId : undefined}
      onChange={event => onChange(event.currentTarget.value)}>
      <option value="">전체</option>
      {Array.from(stages, ([key, [row]]) => {
        if (!row || !Number.isInteger(row.stage) || row.stage < 0 || row.stage > 3) return null;
        return <option key={key} value={key}>{stageLabel(row)}</option>;
      })}
    </select>
    {selected && <small id={descriptionId}
      style={{ display: "block", whiteSpace: "normal", overflowWrap: "anywhere" }}>
      {stageLabel(selected)}
    </small>}
  </label>;
}
