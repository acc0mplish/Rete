import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import type { SavedDevice } from "../lib/api";
import { deviceTitle, fmtCode } from "../lib/devices";
import { useLang } from "../lib/i18n";
import { useStore } from "../lib/store";
import {
  useVault,
  vaultMessage,
  vaultRequest,
  type VaultProvider,
  type VaultRequest,
} from "../lib/vault";
import { VaultBindingForm } from "./VaultBindingForm";
import { vaultCopy } from "./vaultSettingsCopy";
import "./management/klic.css";
import "./vaultSettings.css";

type Choice = "off" | VaultProvider;

const deviceKey = (server: string, code: string) => JSON.stringify([server, code]);
const eligibleDevice = (device: SavedDevice) => !device.hostKey && !device.resume && !device.autoPrivacy;

export function VaultSettings() {
  const live = useVault();
  const devices = useStore((s) => s.devices);
  const lang = useLang();
  const copy = vaultCopy[lang];
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bindTarget, setBindTarget] = useState("");
  const [vaultId, setVaultId] = useState("");
  const [itemId, setItemId] = useState("");
  const [vaultInvalid, setVaultInvalid] = useState(false);
  const [itemInvalid, setItemInvalid] = useState(false);
  const seq = useRef(0);
  const itemRef = useRef<HTMLInputElement>(null);
  const vaultRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (bindTarget && !devices.some((d) => deviceKey(d.server, d.code) === bindTarget && eligibleDevice(d))) {
      setBindTarget("");
      setVaultId("");
      setItemId("");
      setVaultInvalid(false);
      setItemInvalid(false);
    }
  }, [bindTarget, devices]);

  function clearDraft() {
    setBindTarget("");
    setVaultId("");
    setItemId("");
    setVaultInvalid(false);
    setItemInvalid(false);
  }

  async function perform(request: VaultRequest, done: string) {
    if (busy) return;
    const token = ++seq.current;
    setBusy(true);
    setStatus(null);
    setError(null);
    try {
      await vaultRequest(request);
      if (seq.current !== token) return;
      setStatus(done);
    } catch (err) {
      if (seq.current !== token) return;
      setError(vaultMessage(err, lang));
    } finally {
      if (seq.current === token) {
        clearDraft();
        setBusy(false);
      }
    }
  }

  async function cancel() {
    if (!busy || cancelling) return;
    const token = ++seq.current;
    setCancelling(true);
    setStatus(null);
    setError(null);
    try {
      await vaultRequest({ action: "cancel" });
      if (seq.current !== token) return;
      setStatus(copy.cancelled);
    } catch (err) {
      if (seq.current !== token) return;
      setError(vaultMessage(err, lang));
    } finally {
      if (seq.current === token) {
        clearDraft();
        setCancelling(false);
        setBusy(false);
      }
    }
  }

  if (!live) return null;
  const view = live;
  const selected = view.selected;
  const selectedProvider: VaultProvider | null = selected === "off" ? null : selected;
  const providerReady = !!selectedProvider && !view.blocked.includes(selectedProvider);
  const choices: Choice[] = ["off", ...view.providers];
  if (selected !== "off" && !choices.includes(selected)) choices.push(selected);
  const eligibleDevices = devices.filter(eligibleDevice);
  const targetDevice = eligibleDevices.find((d) => deviceKey(d.server, d.code) === bindTarget) ?? null;
  const stale = view.bindings.filter((b) => !devices.some((d) => d.server === b.server && d.code === b.code));
  const providerName = (provider: VaultProvider) => copy.providers[provider] ?? provider;
  const bindingFor = (server: string, code: string) =>
    view.bindings.find((b) => b.server === server && b.code === code) ?? null;

  function selectProvider(provider: Choice) {
    if (busy || provider === selected) return;
    clearDraft();
    setStatus(null);
    setError(null);
    void perform({ action: "select", provider }, copy.status.select);
  }

  function openBinding(server: string, code: string) {
    const device = eligibleDevices.find((d) => d.server === server && d.code === code);
    if (!device) return;
    setBindTarget(deviceKey(server, code));
    setVaultId("");
    setItemId("");
    setVaultInvalid(false);
    setItemInvalid(false);
    setError(null);
    setStatus(null);
    itemRef.current?.focus();
  }

  function submitBind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!targetDevice) {
      setError(copy.deviceRequired);
      return;
    }
    if (!selectedProvider || !providerReady) {
      setError(copy.providerRequired);
      return;
    }
    const needsVault = selectedProvider === "onePassword";
    const vault = vaultId.trim();
    const item = itemId.trim();
    const vaultMissing = needsVault && !vault;
    const itemMissing = !item;
    setVaultInvalid(vaultMissing);
    setItemInvalid(itemMissing);
    if (vaultMissing || itemMissing) {
      if (vaultMissing) vaultRef.current?.focus();
      else itemRef.current?.focus();
      return;
    }
    const request: VaultRequest = needsVault
      ? { action: "bind", server: targetDevice.server, code: targetDevice.code, provider: selectedProvider, vaultId: vault, itemId: item }
      : { action: "bind", server: targetDevice.server, code: targetDevice.code, provider: selectedProvider, itemId: item };
    void perform(request, copy.status.bind);
  }

  const titleId = `${id}-title`;

  return (
    <section className="rete-ms group vault-settings" data-testid="vault-settings" lang={lang} aria-labelledby={titleId}>
      <h2 className="group-title" id={titleId}>{copy.title}</h2>
      <div className="rows vault-settings__body">
        <div className="row stack">
          <div className="row-text">
            <div className="row-desc">{copy.intro}</div>
          </div>
          <div className="vault-settings__choices" role="group" aria-label={copy.providerLabel}>
            {choices.map((provider) => {
              const blocked = provider !== "off" && view.blocked.includes(provider);
              return (
                <button
                  key={provider}
                  type="button"
                  className="vault-settings__choice"
                  aria-pressed={provider === selected}
                  disabled={busy || provider === selected || blocked}
                  title={blocked ? copy.blockedNote : undefined}
                  onClick={() => selectProvider(provider)}
                >
                  <span>{provider === "off" ? copy.off : providerName(provider)}</span>
                  {blocked && <span className="vault-settings__tag">{copy.blockedTag}</span>}
                </button>
              );
            })}
          </div>
          {selected === "off" && <div className="row-desc">{copy.offHint}</div>}
          {selected !== "off" && view.blocked.includes(selected) && <div className="row-desc">{copy.blockedHint}</div>}
          <div className="vault-settings__status" role="status" aria-live="polite">{busy ? copy.busy : status ?? ""}</div>
          {error && <div className="field-error vault-settings__alert" role="alert">{error}</div>}
          {busy && (
            <div className="vault-settings__actions">
              <button type="button" className="ghost-btn small" disabled={cancelling} onClick={() => void cancel()}>
                {copy.cancel}
              </button>
            </div>
          )}
        </div>

        <div className="row stack">
          <div className="row-text">
            <div className="row-title">{copy.devicesTitle}</div>
            <div className="row-desc">{copy.devicesHint}</div>
          </div>
          {devices.length === 0 ? (
            <div className="row-desc">{copy.noDevices}</div>
          ) : (
            <ul className="vault-settings__list">
              {devices.map((device) => {
                const binding = bindingFor(device.server, device.code);
                const eligible = eligibleDevice(device);
                const canTest = eligible && providerReady && !!selectedProvider && binding?.provider === selectedProvider;
                return (
                  <li key={deviceKey(device.server, device.code)} className="vault-settings__row">
                    <div className="vault-settings__row-text">
                      <div className="row-title">{deviceTitle(device)}</div>
                      <div className="row-desc">
                        <span className="mono">{fmtCode(device.code)}</span>{" · "}
                        <span className="mono">{device.server}</span>
                      </div>
                      <div className="row-desc vault-settings__muted">
                        {binding ? copy.boundTo(providerName(binding.provider)) : copy.notBound}
                      </div>
                    </div>
                    <div className="vault-settings__actions">
                      {binding ? (
                        <>
                          <button
                            type="button"
                            className="ghost-btn small"
                            disabled={busy || !providerReady || !eligible}
                            onClick={() => openBinding(device.server, device.code)}
                          >
                            {copy.change}
                          </button>
                          <button
                            type="button"
                            className="ghost-btn small"
                            disabled={busy || !canTest}
                            onClick={() => {
                              if (canTest) void perform({ action: "test", server: device.server, code: device.code }, copy.status.test);
                            }}
                          >
                            {copy.test}
                          </button>
                          <button
                            type="button"
                            className="danger-ghost small"
                            disabled={busy}
                            onClick={() => void perform({ action: "remove", server: device.server, code: device.code }, copy.status.remove)}
                          >
                            {copy.remove}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="ghost-btn small"
                          disabled={busy || !providerReady || !eligible}
                          onClick={() => openBinding(device.server, device.code)}
                        >
                          {copy.add}
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {providerReady && selectedProvider && eligibleDevices.length > 0 && (
          <VaultBindingForm
            copy={copy}
            busy={busy}
            provider={selectedProvider}
            devices={eligibleDevices}
            target={bindTarget}
            vaultId={vaultId}
            itemId={itemId}
            invalid={itemInvalid}
            vaultInvalid={vaultInvalid}
            itemRef={itemRef}
            vaultRef={vaultRef}
            onTargetChange={(value) => {
              setBindTarget(value);
              setVaultId("");
              setItemId("");
              setVaultInvalid(false);
              setItemInvalid(false);
              setError(null);
              setStatus(null);
            }}
            onVaultChange={(value) => {
              setVaultId(value);
              if (vaultInvalid) setVaultInvalid(false);
            }}
            onItemChange={(value) => {
              setItemId(value);
              if (itemInvalid) setItemInvalid(false);
            }}
            onSubmit={submitBind}
            onClear={clearDraft}
          />
        )}

        {stale.length > 0 && (
          <div className="row stack">
            <div className="row-text">
              <div className="row-title">{copy.staleTitle}</div>
              <div className="row-desc">{copy.staleHint}</div>
            </div>
            <ul className="vault-settings__list">
              {stale.map((binding) => (
                <li key={`${deviceKey(binding.server, binding.code)}-${binding.provider}`} className="vault-settings__row">
                  <div className="vault-settings__row-text">
                    <div className="row-title mono">{fmtCode(binding.code)}</div>
                    <div className="row-desc">
                      <span className="mono">{binding.server}</span>{" · "}
                      <span>{providerName(binding.provider)}</span>
                    </div>
                  </div>
                  <div className="vault-settings__actions">
                    <button
                      type="button"
                      className="danger-ghost small"
                      disabled={busy}
                      onClick={() => void perform({ action: "remove", server: binding.server, code: binding.code }, copy.status.remove)}
                    >
                      {copy.remove}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
