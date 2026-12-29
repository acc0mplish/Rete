import { useState } from "react";
import type { SavedDevice } from "../lib/api";
import type { BackupCopy } from "../lib/backup-copy";
import type { BackupPlan } from "../lib/backup-metadata";
import { toolbarChanged, toolbarKeys } from "../lib/backup-transfer";

type Props = {
  copy: BackupCopy;
  plan: BackupPlan;
  blocked: number;
  devices: readonly SavedDevice[];
  onApply: (toolbar: boolean, indices: ReadonlySet<number>) => void;
  onCancel: () => void;
};

export function SettingsBackupPreview({ copy, plan, blocked, devices, onApply, onCancel }: Props) {
  const [toolbar, setToolbar] = useState(false);
  const [indices, setIndices] = useState<ReadonlySet<number>>(() => new Set());
  const canReplaceToolbar = toolbarChanged(plan.before, plan.after);
  const flag = (value: boolean) => value ? copy.on : copy.off;
  const view = (value: number) => value === 0 ? copy.defaultView : value === -1 ? copy.fit : `${value}%`;

  return (
    <div className="settings-backup__preview" data-testid="backup-preview">
      <h4>{copy.preview}</h4>
      <p>{copy.preserve}</p>
      <p data-testid="backup-unmatched">{copy.skipped} ({plan.skipped})</p>
      {blocked > 0 && <p data-testid="backup-blocked">{copy.blocked} ({blocked})</p>}
      <dl className="settings-backup__values">
        {toolbarKeys.map((key, index) => (
          <div key={key}>
            <dt>{copy.toolbar[index]}</dt>
            <dd>{copy.current} {flag(plan.before[key])} / {copy.incoming} {flag(plan.after[key])}</dd>
          </div>
        ))}
      </dl>
      {canReplaceToolbar && (
        <label><input type="checkbox" data-testid="backup-replace-toolbar"
          checked={toolbar} onChange={(event) => setToolbar(event.currentTarget.checked)} /> {copy.replaceToolbar}</label>
      )}
      {plan.changes.map(({ index, before, after }) => {
        const device = devices[index];
        const title = device.alias?.trim() || device.name.trim() || `${copy.device} ${index + 1}`;
        return (
          <label key={index} className="settings-backup__device" data-testid={`backup-device-${index}`}>
            <input type="checkbox" data-testid={`backup-replace-device-${index}`}
              checked={indices.has(index)} onChange={(event) => {
                const next = new Set(indices);
                if (event.currentTarget.checked) next.add(index);
                else next.delete(index);
                setIndices(next);
              }} />
            <span>{copy.replaceDevice} · {title}<br />{copy.current} {view(before)} / {copy.incoming} {view(after)}</span>
          </label>
        );
      })}
      {!canReplaceToolbar && plan.changes.length === 0 && <p>{copy.unchanged}</p>}
      <div className="settings-backup__actions">
        <button type="button" className="primary-btn" data-testid="backup-confirm"
          disabled={!toolbar && indices.size === 0} onClick={() => onApply(toolbar, indices)}>{copy.confirmation}</button>
        <button type="button" className="ghost-btn" data-testid="backup-cancel" onClick={onCancel}>{copy.cancel}</button>
      </div>
    </div>
  );
}
