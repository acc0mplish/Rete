import type { SavedDevice } from "./api";
import type { BackupPlan } from "./backup-metadata";
import { MAX_DEVICES, sameDevice } from "./devices.ts";
import type { Session, store } from "./store";
import type { ToolbarPreferences } from "./toolbar-preferences";

export const toolbarKeys = ["autoHide", "stats", "encoder"] as const;
export const toolbarChanged = (before: ToolbarPreferences, after: ToolbarPreferences) =>
  toolbarKeys.some((key) => before[key] !== after[key]);

export function validBackupPassphrase(value: string): boolean {
  return value.length >= 12 && value.length <= 256 && !/[\uD800-\uDFFF]/u.test(value);
}

type Change = BackupPlan["changes"][number];

export function patchedBackupDevice(devices: readonly SavedDevice[], change: Change): SavedDevice | null {
  const device = devices[change.index];
  if (!device || devices.length > MAX_DEVICES) return null;
  const current = device.viewStyle;
  const before = current?.mode === "localFit" ? -1 : current?.percent ?? 0;
  if (before !== change.before || before === change.after) return null;
  if (devices.some((other, index) => index !== change.index && sameDevice(other, device))) return null;
  // restoreDevice sorts by lastUsed and inserts the restored record first among ties.
  if (devices.some((other, index) => index > 0 && devices[index - 1].lastUsed < other.lastUsed)
    || devices[change.index - 1]?.lastUsed === device.lastUsed) return null;

  const viewStyle: SavedDevice["viewStyle"] = change.after === 0 ? null
    : change.after === -1 ? { mode: "localFit" }
      : { mode: "native", percent: change.after };
  return { ...device, viewStyle };
}

export function sameBackupRows(left: readonly SavedDevice[], right: readonly SavedDevice[]): boolean {
  return left.length === right.length && left.every((device, index) => device === right[index]);
}

export function backupDownload(bytes: Uint8Array<ArrayBuffer>) {
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "rete-settings.retebackup";

  const timer = window.setTimeout(revoke, 1000);
  function revoke() {
    window.clearTimeout(timer);
    URL.revokeObjectURL(url);
  }

  return { link, revoke };
}

type BackupStore = Pick<typeof store, "get" | "subscribe">;
type Scope = Pick<ReturnType<BackupStore["get"]>, "app" | "selectedServer" | "servers" | "sessions">;

function sessionScope(session: Session) {
  const { id, sid, state, kind, server } = session;
  const mode = session.kind === "desktop" ? session.mode : "terminal";
  const locked = session.kind === "desktop" && session.viewOnlyLocked;
  const pending = session.kind === "desktop" && session.viewOnlyPending;
  const applicationLocked = session.kind === "desktop" && session.appState === "locked";
  const connection = session.kind === "desktop" ? session.qualityConnection : session.number;
  return (live: Session) => live === session && live.id === id && live.sid === sid
    && live.state === state && live.kind === kind && live.server === server
    && (live.kind === "desktop" ? live.mode === mode && live.qualityConnection === connection
      && live.viewOnlyLocked === locked && live.viewOnlyPending === pending
      && (live.appState === "locked") === applicationLocked
      : live.number === connection);
}

export function backupScope({ app, selectedServer, servers, sessions }: Scope) {
  const relay = servers.find(row => row.server === selectedServer);
  const link = relay?.link;
  const status = relay?.status;
  const relayState = status?.state;
  const fingerprint = relay?.fingerprint;
  const remembered = relay?.remembered;
  const brand = app?.brandId;
  const checks = sessions.map(sessionScope);
  return (live: Scope) => {
    const selected = live.servers.find(row => row.server === live.selectedServer);
    return !!app && live.app === app && live.app.brandId === brand && !!relay && !!selected
      && selectedServer === live.selectedServer && selected.link === link
      && selected.status === status && selected.status.state === relayState
      && selected.fingerprint === fingerprint && selected.remembered === remembered
      && live.sessions === sessions && live.sessions.length === checks.length
      && checks.every((matches, index) => matches(live.sessions[index]));
  };
}

export function observeBackupScope(source: BackupStore, invalidate: () => void) {
  let observed: readonly Session[] = [];
  let stops: Array<() => void> = [];
  function sync() {
    const sessions = source.get().sessions;
    if (observed === sessions) return;
    stops.forEach(stop => stop());
    observed = sessions;
    stops = sessions.map(session => session.subscribe(invalidate));
  }
  sync();
  const unsubscribe = source.subscribe(() => { sync(); invalidate(); });
  return () => {
    unsubscribe();
    stops.forEach(stop => stop());
  };
}
