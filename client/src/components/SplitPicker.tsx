import { useContext, useEffect, useRef, useState } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import { api } from "../lib/api";
import { deviceTitle } from "../lib/devices";
import {
  dispatchSavedDevice,
  type SavedDeviceBlock,
  type SavedDeviceMode,
  type SavedDeviceTarget,
} from "../lib/saved-device-actions";
import { selectedRelay, store, useStore, type RelayState } from "../lib/store";
import { profilesRegistered } from "./ConnectionProfile";
import { savedDeviceDispatch } from "./DeviceList";
import { savedDeviceReason } from "./SavedDeviceActions";
import { SplitReturn, type SplitSnapshot } from "./SplitReturn";

const COPY = {
  en: {
    selectDevice: "Choose a device",
    placeholder: "Select device",
    connect: "Connect",
    devices: "Select devices",
    failed: "Could not connect.",
  },
  ko: {
    selectDevice: "기기 선택",
    placeholder: "기기 선택",
    connect: "연결",
    devices: "기기 선택",
    failed: "연결하지 못했습니다.",
  },
} as const;

function sameRelay(current: RelayState | undefined, expected: RelayState) {
  return current?.server === expected.server && current.link === expected.link
    && current.fingerprint === expected.fingerprint;
}

export function SplitPicker({
  lang,
  snapshot,
  index,
  onDevices,
}: {
  lang: "ko" | "en";
  snapshot: SplitSnapshot;
  index: number;
  onDevices: () => void;
}) {
  const copy = COPY[lang];
  const bridge = useContext(SplitReturn);
  const relay = useStore(selectedRelay);
  const busy = useStore((state) => state.draft.busy || state.savingServers);
  const allDevices = useStore((state) => state.devices);
  const devices = allDevices.filter((d) => d.server === relay.server);
  const [selected, setSelected] = useState("");
  const [error, setError] = useState<SavedDeviceBlock | "failed" | undefined>();
  const [dispatching, setDispatching] = useState(false);
  const chosen = devices.find((d) => d.code === selected) ?? null;

  const mounted = useRef(true);
  const pending = useRef(false);
  const attempt = useRef(0);
  const pendingTarget = useRef<{ target: SavedDeviceTarget; kind: "terminal" | "desktop" } | null>(null);
  const relayRef = useRef(relay);

  function cancelPending() {
    if (!pending.current) return;
    attempt.current += 1;
    pending.current = false;
    pendingTarget.current = null;
    if (mounted.current) {
      setDispatching(false);
      setError(undefined);
    }
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const target = pendingTarget.current;
      if (!pending.current || !target) return;
      const current = store.get();
      const session = current.sessions.find((s) => s.id === current.view);
      if (session && session.server === target.target.device.server
          && session.code === target.target.device.code && session.kind === target.kind) return;
      attempt.current += 1;
      pending.current = false;
      pendingTarget.current = null;
    };
  }, []);

  useEffect(() => {
    const previous = relayRef.current;
    if (previous.server === relay.server && previous.link === relay.link
        && previous.fingerprint === relay.fingerprint) return;
    relayRef.current = relay;
    cancelPending();
    setSelected("");
    setError(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relay.server, relay.link, relay.fingerprint]);

  useEffect(() => {
    if (selected && !allDevices.some((d) => d.server === relay.server && d.code === selected)) {
      cancelPending();
      setSelected("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDevices, relay.server, selected]);

  // Cancel a pending launch if the user navigates away from the workspace,
  // unless the navigation is the session opened by this launch.
  useEffect(() => {
    const unsubscribe = store.subscribe(() => {
      if (!pending.current) return;
      const current = store.get();
      if (current.view === "home") return;
      const target = pendingTarget.current;
      const session = current.sessions.find((s) => s.id === current.view);
      if (target && session && session.server === target.target.device.server
          && session.code === target.target.device.code && session.kind === target.kind) return;
      cancelPending();
    });
    return () => {
      unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function restoreAfterOpen(id: number, target: SavedDeviceTarget, kind: "terminal" | "desktop") {
    if (attempt.current !== id) return false;
    const current = store.get();
    const session = current.sessions.find((s) => s.id === current.view);
    if (!session || session.server !== target.device.server || session.code !== target.device.code
        || session.kind !== kind) return false;
    if (current.parkedTabs.includes(session)) return false;
    if (current.selectedServer !== target.relay.server) return false;
    const currentRelay = current.servers.find((r) => r.server === current.selectedServer);
    if (!sameRelay(currentRelay, target.relay)) return false;
    if (!bridge || !bridge.alive) return false;
    bridge.active = null;
    bridge.resume = {
      ...snapshot,
      slots: snapshot.slots.map((value, i) => i === index ? session.id : value === session.id ? null : value),
    };
    store.setView("home");
    return true;
  }

  function connect() {
    if (pending.current || dispatching || busy) return;
    const device = chosen;
    if (!device) return;
    const kind: "terminal" | "desktop" = snapshot.terminal ? "terminal" : "desktop";
    const mode: SavedDeviceMode = kind;
    const target: SavedDeviceTarget = { device, relay };
    const id = ++attempt.current;
    pending.current = true;
    pendingTarget.current = { target, kind };
    setError(undefined);
    setDispatching(true);

    const profiles = import.meta.env.VITE_RETE_PROFILES === "1"
      && profilesRegistered(api.kind, BUILD_PROFILE, EXCLUDED_MODULE_IDS);
    const dispatch = savedDeviceDispatch(profiles);
    const stillSelected = () => {
      if (!mounted.current || attempt.current !== id || !pending.current) return false;
      const current = store.get();
      if (current.view !== "home" || current.selectedServer !== target.relay.server) return false;
      const currentRelay = current.servers.find((r) => r.server === current.selectedServer);
      if (!sameRelay(currentRelay, target.relay)) return false;
      if (!current.devices.includes(target.device)) return false;
      return true;
    };

    void (async () => {
      let reason: SavedDeviceBlock | undefined;
      try {
        reason = await dispatchSavedDevice(dispatch, target, mode, stillSelected);
      } catch {
        if (attempt.current === id && pending.current) {
          pending.current = false;
          pendingTarget.current = null;
          if (mounted.current) {
            setDispatching(false);
            setError("failed");
          }
        }
        return;
      }
      if (attempt.current !== id || !pending.current) return;
      pending.current = false;
      pendingTarget.current = null;
      if (reason) {
        if (mounted.current) {
          setDispatching(false);
          setError(reason);
        }
        return;
      }
      const restored = restoreAfterOpen(id, target, kind);
      if (mounted.current) {
        setDispatching(false);
        if (restored) {
          setSelected("");
          setError(undefined);
        } else {
          setError("failed");
        }
      }
    })();
  }

  return (
    <div className="split-picker">
      <div className="split-pane-actions">
        <select
          data-testid="split-device"
          aria-label={copy.selectDevice}
          disabled={dispatching || busy}
          value={chosen ? chosen.code : ""}
          onChange={(event) => {
            cancelPending();
            setError(undefined);
            setSelected(event.currentTarget.value);
          }}
        >
          <option value="">{copy.placeholder}</option>
          {devices.map((device) => (
            <option key={`${device.server}/${device.code}`} value={device.code}>{deviceTitle(device)}</option>
          ))}
        </select>
        <button
          type="button"
          data-testid="split-connect"
          disabled={!chosen || dispatching || busy}
          aria-busy={dispatching || undefined}
          onClick={connect}
        >
          {copy.connect}
        </button>
      </div>
      <button type="button" className="split-select-devices" onClick={onDevices}>
        {copy.devices}
      </button>
      {error && (
        <p className="field-error" role="alert">
          {error === "failed" ? copy.failed : savedDeviceReason(error)}
        </p>
      )}
    </div>
  );
}
