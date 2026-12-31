import { useId, useRef, type FormEvent, type RefObject } from "react";
import type { SavedDevice } from "../lib/api";
import { deviceTitle, fmtCode } from "../lib/devices";
import type { VaultProvider } from "../lib/vault";
import { GlassSelect } from "./LiquidGlass";
import type { VaultCopy } from "./vaultSettingsCopy";

const deviceKey = (server: string, code: string) => JSON.stringify([server, code]);
const eligibleDevice = (device: SavedDevice) => !device.hostKey && !device.resume;

export function VaultBindingForm({
  copy,
  busy,
  provider,
  devices,
  target,
  vaultId,
  itemId,
  invalid,
  vaultInvalid = false,
  itemRef,
  vaultRef,
  onTargetChange,
  onVaultChange,
  onItemChange,
  onSubmit,
  onClear,
}: {
  copy: VaultCopy;
  busy: boolean;
  provider: VaultProvider;
  devices: SavedDevice[];
  target: string;
  vaultId: string;
  itemId: string;
  invalid: boolean;
  vaultInvalid?: boolean;
  itemRef: RefObject<HTMLInputElement | null>;
  vaultRef?: RefObject<HTMLInputElement | null>;
  onTargetChange: (value: string) => void;
  onVaultChange: (value: string) => void;
  onItemChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClear: () => void;
}) {
  const id = useId();
  const internalVaultRef = useRef<HTMLInputElement>(null);
  const deviceSelectId = `${id}-device`;
  const vaultInputId = `${id}-vault`;
  const itemInputId = `${id}-item`;
  const formatHintId = `${id}-format-hint`;
  const idsHintId = `${id}-ids-hint`;
  const vaultErrorId = `${id}-vault-error`;
  const itemErrorId = `${id}-item-error`;
  const showVaultId = provider === "onePassword";
  const eligibleDevices = devices.filter(eligibleDevice);
  const selectedDevice = eligibleDevices.some((device) => deviceKey(device.server, device.code) === target);
  const describedBy = (errorId?: string) =>
    [formatHintId, idsHintId, errorId].filter(Boolean).join(" ");
  return (
    <form className="row stack vault-settings__bind" aria-label={copy.bind} onSubmit={onSubmit}>
      <div className="vault-settings__field">
        <label className="field-label" htmlFor={deviceSelectId}>{copy.deviceLabel}</label>
        <GlassSelect
          id={deviceSelectId}
          value={target}
          disabled={busy}
          onChange={(event) => onTargetChange(event.currentTarget.value)}
        >
          <option value="" disabled>{copy.chooseDevice}</option>
          {eligibleDevices.map((device) => {
            const key = deviceKey(device.server, device.code);
            return (
              <option key={key} value={key}>
                {`${deviceTitle(device)} · ${fmtCode(device.code)}`}
              </option>
            );
          })}
        </GlassSelect>
      </div>
      {showVaultId && (
        <div className="vault-settings__field">
          <label className="field-label" htmlFor={vaultInputId}>{copy.vaultIdLabel}</label>
          <input
            ref={vaultRef ?? internalVaultRef}
            id={vaultInputId}
            name="vaultId"
            className={`text-input mono ${vaultInvalid ? "invalid" : ""}`}
            value={vaultId}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-required="true"
            aria-invalid={vaultInvalid}
            aria-describedby={describedBy(vaultInvalid ? vaultErrorId : undefined)}
            disabled={busy}
            onChange={(event) => onVaultChange(event.currentTarget.value)}
          />
          {vaultInvalid && <div id={vaultErrorId} className="field-error" role="alert">{copy.vaultRequired}</div>}
        </div>
      )}
      <div className="vault-settings__field">
        <label className="field-label" htmlFor={itemInputId}>{copy.itemIdLabel}</label>
        <input
          ref={itemRef}
          id={itemInputId}
          name="itemId"
          className={`text-input mono ${invalid ? "invalid" : ""}`}
          value={itemId}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          aria-required="true"
          aria-invalid={invalid}
          aria-describedby={describedBy(invalid ? itemErrorId : undefined)}
          disabled={busy}
          onChange={(event) => onItemChange(event.currentTarget.value)}
        />
        {invalid && <div id={itemErrorId} className="field-error" role="alert">{copy.itemRequired}</div>}
      </div>
      <div id={formatHintId} className="field-hint">{copy.formatHints[provider]}</div>
      <div id={idsHintId} className="field-hint">{copy.idsHint}</div>
      <div className="vault-settings__actions">
        <button type="submit" className="primary-btn small" disabled={busy || !selectedDevice}>
          {copy.bind}
        </button>
        <button
          type="button"
          className="ghost-btn small"
          disabled={busy || (!target && !(showVaultId && vaultId) && !itemId)}
          onClick={onClear}
        >
          {copy.clear}
        </button>
      </div>
    </form>
  );
}
