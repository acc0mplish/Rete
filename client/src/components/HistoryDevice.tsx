import { useEffect, useState } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import { openSession } from "../lib/actions";
import { api, type SavedDevice } from "../lib/api";
import { bestCodec } from "../lib/codec";
import { resolveHistoryDevices, uniqueHistoryDevice } from "../lib/history-device";
import { useLang } from "../lib/i18n";
import { managedQuality } from "../lib/managed-quality";
import { presetSettings } from "../lib/presets";
import type { HistoryEntry } from "../lib/session-history";
import { isDesktop, selectedRelay, store, useStore } from "../lib/store";
import { desktopConnectionProfile, profilesRegistered } from "./ConnectionProfile";

const empty = new Map<HistoryEntry, SavedDevice>();

export function canUseHistoryDevices(state: ReturnType<typeof store.get>, server: string): boolean {
  return api.kind === "desktop" && state.devicesSaved && !state.devicesSaveFailed && !!server && !managedQuality(server);
}

export function historyDeviceName(device: SavedDevice): string {
  return device.alias?.trim() || device.name.trim() || "";
}

export function useHistoryDevices(entries: HistoryEntry[], enabled: boolean) {
  const state = useStore((current) => current);
  const { devices, selectedServer } = state;
  const allowed = enabled && canUseHistoryDevices(state, selectedServer);
  const [resolved, setResolved] = useState<{
    entries: HistoryEntry[];
    devices: SavedDevice[];
    server: string;
    matches: Map<HistoryEntry, SavedDevice>;
  }>();

  useEffect(() => {
    if (!allowed || !entries.some((entry) => entry.device)) {
      setResolved(undefined);
      return;
    }
    let current = true;
    void resolveHistoryDevices(entries.map((entry) => entry.device), devices, selectedServer).then((result) => {
      if (!current) return;
      const matches = new Map<HistoryEntry, SavedDevice>();
      result.forEach((device, index) => { if (device) matches.set(entries[index], device); });
      setResolved({ entries, devices, server: selectedServer, matches });
    });
    return () => { current = false; };
  }, [allowed, entries, devices, selectedServer]);

  const matches = allowed && resolved?.entries === entries && resolved.devices === devices &&
    resolved.server === selectedServer ? resolved.matches : empty;
  return { state, matches };
}

function connectionQuality(state: ReturnType<typeof store.get>, rendered: SavedDevice) {
  const relay = selectedRelay(state);
  if (!relay || state.view !== "home" || state.confirm || state.draft.busy || state.savingServers ||
      relay.server !== rendered.server || !relay.link || relay.status.state !== "connected" ||
      !canUseHistoryDevices(state, relay.server)) return;
  const device = uniqueHistoryDevice(state.devices, relay.server, rendered.code);
  if (device !== rendered) return;
  const active = state.sessions.find((session) => isDesktop(session) && session.mode === "desktop" &&
    session.server === device.server && session.code === device.code);
  if (active && active.state !== "closed" &&
      (!isDesktop(active) || active.state !== "live" || active.sid === null || active.hostKey !== device.hostKey)) return;

  if (import.meta.env.VITE_RETE_PROFILES === "1" && profilesRegistered(api.kind, BUILD_PROFILE, EXCLUDED_MODULE_IDS)) {
    return desktopConnectionProfile(state.devices, relay.server, device.code,
      state.draft.preset, state.decoders, true)?.quality;
  }
  const codec = bestCodec(state.decoders);
  return codec ? device.quality ?? presetSettings(state.draft.preset, codec) : undefined;
}

export function HistoryDevice({ device, state, authorize }: {
  device: SavedDevice;
  state: ReturnType<typeof store.get>;
  authorize: (act: () => void) => Promise<void>;
}) {
  const lang = useLang();
  const reconnect = lang === "ko" ? "다시 연결" : "Reconnect";
  const name = historyDeviceName(device);
  return (
    <button type="button" className="ghost-btn small" disabled={!connectionQuality(state, device)}
      aria-label={name ? `${reconnect} · ${name}` : reconnect}
      onClick={() => void authorize(() => {
        const quality = connectionQuality(store.get(), device);
        if (quality) void openSession(device.code, quality, { mode: "desktop" });
      })}>{reconnect}</button>
  );
}
