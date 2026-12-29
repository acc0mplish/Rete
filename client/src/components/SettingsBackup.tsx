import { useLayoutEffect, useRef, useState } from "react";
import { restoreDevice } from "../lib/actions";
import { api } from "../lib/api";
import { backupCopy, type BackupCopy } from "../lib/backup-copy";
import { MAX_BACKUP_BYTES, openBackup, sealBackup } from "../lib/backup-crypto";
import { collectBackup, planBackup, type BackupPlan } from "../lib/backup-metadata";
import { backupDownload, backupScope, observeBackupScope, patchedBackupDevice, sameBackupRows, toolbarChanged, validBackupPassphrase } from "../lib/backup-transfer";
import { localToolPreferences } from "../lib/local-tool-preferences";
import { store, useStore } from "../lib/store";
import { applyToolbarReview } from "../lib/toolbar-coordination";
import { toolbarPreferences } from "../lib/toolbar-preferences";
import { localToolAvailable } from "../modules/local-tools";
import { SettingsBackupPreview } from "./SettingsBackupPreview";
import "./settingsBackup.css";
function allowed() {
  return import.meta.env.RETE_DESKTOP && api.kind === "desktop" && import.meta.env.VITE_RETE_BACKUP === "1"
    && localToolAvailable("ui.backup") && localToolPreferences().get("ui.backup");
}

function snapshot() {
  const { devices, devicesSaved } = store.get();
  return { controller: new AbortController(), devices, rows: [...devices], devicesSaved, toolbar: toolbarPreferences().refresh(),
    scope: backupScope(store.get()), approval: localToolPreferences().backupApproval() };
}

type Snapshot = ReturnType<typeof snapshot>;
type Status = "ready" | "invalid" | "failed" | "stale" | "applied" | "toolbarFailed" | "unsupported";
function current(saved: Snapshot) {
  const live = store.get();
  return allowed() && saved.approval !== null && saved.approval === localToolPreferences().backupApproval()
    && saved.scope(live) && live.devicesSaved === saved.devicesSaved && live.devices === saved.devices
    && sameBackupRows(live.devices, saved.rows) && toolbarPreferences().matches(saved.toolbar);
}

export function SettingsBackup({ lang }: { lang: "en" | "ko" }) {
  const [open, setOpen] = useState(false);
  const copy = backupCopy[lang];
  if (!allowed()) return null;
  return (
    <section className="settings-backup" lang={lang} data-testid="settings-backup">
      <div className="row">
        <div className="row-text"><div className="row-title">{copy.title}</div><div className="row-desc">{copy.hint}</div></div>
        <button type="button" className="ghost-btn small" aria-expanded={open} data-testid="backup-toggle"
          onClick={() => { if (allowed()) setOpen(!open); }}>{open ? copy.close : copy.title}</button>
      </div>
      {open && <BackupPanel copy={copy} lang={lang} />}
    </section>
  );
}

function BackupPanel({ copy, lang }: { copy: BackupCopy; lang: "en" | "ko" }) {
  const [review, setReview] = useState<{ plan: BackupPlan; saved: Snapshot; blocked: number }>();
  const [status, setStatus] = useState<Status>();
  const [busy, setBusy] = useState(false);
  const [deviceWrite, setDeviceWrite] = useState(false);
  const failed = useStore((state) => state.devicesSaveFailed);
  const password = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const active = useRef<Snapshot | null>(null);
  const pending = useRef<Snapshot | null>(null);
  const mounted = useRef(false);
  const revoke = useRef<(() => void) | undefined>(undefined);
  function clearInputs() {
    if (password.current) password.current.value = "";
    if (file.current) file.current.value = "";
  }
  useLayoutEffect(() => {
    mounted.current = true;
    function invalidate() {
      if (!allowed() || localToolPreferences().backupApproval() === null) {
        clearInputs();
        revoke.current?.();
      }
      if (active.current && !current(active.current)) {
        cancelReview();
        setStatus("stale");
      }
    }
    const unsubscribe = [observeBackupScope(store, invalidate), toolbarPreferences().subscribe(invalidate),
      localToolPreferences().subscribe(invalidate)];
    return () => {
      pending.current?.controller.abort();
      mounted.current = false;
      active.current = null;
      pending.current = null;
      clearInputs();
      revoke.current?.();
      unsubscribe.forEach((stop) => stop());
    };
  }, []);
  async function transfer(mode: "download" | "review") {
    if (pending.current || !allowed()) return;
    const passphrase = password.current?.value ?? "";
    const selected = file.current?.files?.[0];
    clearInputs();
    revoke.current?.();
    setStatus(undefined);
    setDeviceWrite(false);
    if (!validBackupPassphrase(passphrase) || (mode === "review"
      && (!selected || !selected.size || selected.size > MAX_BACKUP_BYTES))) {
      setStatus("invalid");
      return;
    }
    const saved = snapshot();
    if (!current(saved)) { setStatus("stale"); return; }
    active.current = pending.current = saved;
    const live = () => active.current === saved && current(saved);
    setBusy(true);
    let reviewing = false;
    try {
      if (mode === "download") {
        const metadata = await collectBackup(saved.toolbar, saved.rows);
        if (!live()) return;
        const bytes = await sealBackup(metadata, passphrase);
        if (!live()) return;
        const download = backupDownload(bytes);
        revoke.current = download.revoke;
        if (!live()) { download.revoke(); return; }
        download.link.click();
        setStatus("ready");
      } else if (selected) {
        const buffer = await selected.arrayBuffer();
        if (!live()) return;
        const metadata = await openBackup(new Uint8Array(buffer), passphrase);
        if (!live()) return;
        const plan = await planBackup(metadata, saved.toolbar, saved.rows);
        if (!live()) return;
        const changes = plan.changes.filter((change) => patchedBackupDevice(saved.rows, change));
        reviewing = true;
        setReview({ saved, plan: { ...plan, changes }, blocked: plan.changes.length - changes.length });
      }
    } catch {
      revoke.current?.();
      if (live()) setStatus("failed");
    } finally {
      if (mounted.current && pending.current === saved) {
        pending.current = null;
        if (!live()) {
          cancelReview();
          setStatus("stale");
        } else if (!reviewing) active.current = null;
        setBusy(false);
      }
    }
  }
  function cancelReview() {
    active.current?.controller.abort();
    active.current = null;
    clearInputs();
    revoke.current?.();
    setReview(undefined);
  }
  async function apply(replace: boolean, indices: ReadonlySet<number>) {
    if (!review || pending.current) return;
    const { plan, saved } = review;
    setBusy(true);
    const after = replace && toolbarChanged(plan.before, plan.after) ? plan.after : undefined;
    const result = await applyToolbarReview(toolbarPreferences(), saved, after, active, pending, current,
      (expected, valid) => {
        for (const change of plan.changes) {
          if (!indices.has(change.index)) continue;
          const patched = patchedBackupDevice(expected.rows, change);
          if (!patched || !valid(expected)) return null;
          const rows = expected.rows.map((row, index) => index === change.index ? patched : row);
          setDeviceWrite(true);
          restoreDevice(patched);
          expected = { ...expected, devices: store.get().devices, rows };
        }
        return expected;
      });
    if (!mounted.current) return;
    if (result && !saved.controller.signal.aborted) { setStatus(result); setReview(undefined); }
    setBusy(false);
  }
  return (
    <div className="settings-backup__body">
      {review && busy ? <button type="button" data-testid="backup-cancel" onClick={cancelReview}>{copy.cancel}</button>
        : review ? <SettingsBackupPreview copy={copy} plan={review.plan} devices={review.saved.rows}
        blocked={review.blocked} onApply={apply} onCancel={cancelReview} /> : (
        <fieldset disabled={busy} className="settings-backup__fields" aria-busy={busy}>
          <label>{copy.password}<input ref={password} type="password" autoComplete="off"
            data-testid="backup-passphrase" /><small>{copy.passwordHint}</small></label>
          <label>{copy.file}<input ref={file} type="file" accept=".retebackup,application/octet-stream"
            data-testid="backup-file" onClick={(event) => { if (!allowed()) event.preventDefault(); }} /></label>
          <div className="settings-backup__actions">
            <button type="button" className="ghost-btn" data-testid="backup-download"
              onClick={() => void transfer("download")}>{copy.download}</button>
            <button type="button" className="ghost-btn" data-testid="backup-review"
              onClick={() => void transfer("review")}>{copy.review}</button>
          </div>
        </fieldset>
      )}
      {(status || deviceWrite) && <div role="status" data-testid="backup-status">
        {status === "unsupported" ? <div>{lang === "ko" ? "복원하려면 Web Locks 지원이 필요합니다." : "Restore requires Web Locks."}</div>
          : status && !(deviceWrite && failed && status === "applied") && <div>{copy[status]}</div>}
        {deviceWrite && <div>{failed ? copy.saveFailed : copy.unconfirmed}</div>}
      </div>}
    </div>
  );
}
