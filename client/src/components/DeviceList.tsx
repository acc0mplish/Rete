import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import {
  forgetDevice, openSession, openTerminal, renameDevice, resetDraft, restoreDevice, setAutoHostMute, setAutoPrivacy,
} from "../lib/actions";
import { api, type DevicePresence, type SavedDevice } from "../lib/api";
import { bestCodec } from "../lib/codec";
import { devicePlatform, deviceTitle, fmtCode, matchDevice, relativeTime, sameDevice, type DeviceId } from "../lib/devices";
import { getLang, useLang, useT } from "../lib/i18n";
import { localScreen } from "../lib/local-screen";
import { dispatchSavedDevice, savedDeviceBlock, type SavedDeviceBlock, type SavedDeviceDispatch, type SavedDeviceMode, type SavedDeviceTarget } from "../lib/saved-device-actions";
import { tabsEnabled } from "../lib/tab-close";
import { tabLimitReached } from "../lib/tab-limit";
import { isModuleRouteActive } from "../modules/runtime";
import { isImeKey } from "../lib/ime-key";
import { sessionStateText } from "../lib/messages";
import { matchPreset, presetName, presetSettings } from "../lib/presets";
import type { RemoteSession } from "../lib/session";
import { isDesktop, selectedRelay, store, useSession, useStore, type RelayState } from "../lib/store";
import { useVault } from "../lib/vault";
import { ConnectionProfile, desktopConnectionProfile, profilesRegistered, type ProfileResolution } from "./ConnectionProfile";
import { SavedDeviceActions, savedDeviceReason } from "./SavedDeviceActions";
import { ToggleRow } from "./SettingsView";
import devicesIllustration from "./devices.svg";
import {
  IconAndroid, IconApple, IconHistory, IconLayers, IconLinux, IconMonitor,
  IconMore, IconPencil, IconPlus, IconSearch, IconShield, IconTerminal, IconTrash, IconVolumeOff, IconWindows,
} from "./Icons";

const HomePalette = import.meta.env.VITE_RETE_PALETTE === "1"
  ? lazy(() => import("./HomePalette").then((module) => ({ default: module.HomePalette })))
  : null;

function usePlainSearch(devices: SavedDevice[]) {
  const [query, updateQuery] = useState("");
  const shown = devices.filter((d) => matchDevice(d, query));
  return { query, updateQuery, shown, grid: undefined, palette: null };
}

function usePaletteSearch(devices: SavedDevice[], server: string, search: RefObject<HTMLInputElement | null>) {
  const [query, setQuery] = useState("");
  const [paletteDevice, setPaletteDevice] = useState<DeviceId | null>(null);
  const grid = useRef<HTMLUListElement>(null);
  const target = paletteDevice?.server === server ? paletteDevice : null;
  const shown = devices.filter((d) => target ? sameDevice(d, target) : matchDevice(d, query));

  const updateQuery = (value: string) => {
    setPaletteDevice(null);
    setQuery(value);
  };

  useLayoutEffect(() => {
    if (!paletteDevice) return;
    if (paletteDevice.server !== server) {
      setPaletteDevice(null);
      setQuery("");
      return;
    }
    const current = store.get();
    if (current.view !== "home" || current.confirm || current.draft.busy || current.savingServers ||
        current.selectedServer !== paletteDevice.server) return;
    grid.current?.querySelector<HTMLButtonElement>(".device-open:enabled")?.focus();
  }, [paletteDevice, server]);

  const palette = HomePalette && (
    <Suspense fallback={null}>
      <HomePalette onDevice={(device) => {
        if (grid.current?.querySelector(".device-rename")) return;
        setQuery(fmtCode(device.code));
        setPaletteDevice({ server: device.server, code: device.code });
      }} onSearch={() => {
        setPaletteDevice(null);
        search.current?.focus();
        search.current?.select();
      }} />
    </Suspense>
  );
  return { query, updateQuery, shown, grid, palette };
}

function usePaletteKeyboard(device: DeviceId, openDesktop: (event: KeyboardEvent<HTMLButtonElement>) => void) {
  const enterArmed = useRef(false);
  const deviceEnter = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Escape") enterArmed.current = false;
    if (e.key !== "Enter") return;
    e.preventDefault();
    const valid = !e.repeat && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229 &&
      !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    if (e.type === "keydown") {
      enterArmed.current = valid;
      return;
    }
    const armed = enterArmed.current;
    enterArmed.current = false;
    const current = store.get();
    if (!armed || !valid || document.activeElement !== e.currentTarget || e.currentTarget.disabled ||
        current.view !== "home" || current.confirm || current.draft.busy || current.savingServers ||
        current.selectedServer !== device.server || !current.devices.some((d) => sameDevice(d, device))) return;
    openDesktop(e);
  };
  return {
    onKeyDown: deviceEnter,
    onKeyUp: deviceEnter,
    onBlur: () => { enterArmed.current = false; },
  };
}

const useDeviceSearch = import.meta.env.VITE_RETE_PALETTE === "1" ? usePaletteSearch : usePlainSearch;
const useDeviceKeyboard = import.meta.env.VITE_RETE_PALETTE === "1" ? usePaletteKeyboard : () => undefined;

function savedDeviceDispatch(profiles: boolean): SavedDeviceDispatch {
  return {
    get: store.get,
    openSession,
    openTerminal,
    focus: store.setView,
    readScreen: localScreen,
    atCapacity: (sessions, replacing) => import.meta.env.VITE_RETE_TABS === "1" &&
      tabsEnabled() && tabLimitReached(sessions, replacing),
    supports: (mode) => {
      if (mode === "terminal") return isModuleRouteActive("terminal");
      if (mode === "application") return isModuleRouteActive("app.remote");
      if (mode === "extension") return isModuleRouteActive("display.extension");
      return true;
    },
    quality: (state, device, mode) => {
      const { decoders } = state;
      if (import.meta.env.VITE_RETE_PROFILES === "1" && profiles && mode === "desktop") {
        return desktopConnectionProfile(state.devices, device.server, device.code,
          state.draft.preset, decoders, true)?.quality ?? null;
      }
      const codec = bestCodec(decoders);
      return codec ? device.quality ?? presetSettings(state.draft.preset, codec) : null;
    },
  };
}

const DEVICE_ICONS = {
  mac: IconApple, ios: IconApple, windows: IconWindows, linux: IconLinux, android: IconAndroid, unknown: IconMonitor,
};

/** 网页版的列表只在本次访问中有效；不为显示历史额外存储设备数据。 */
export function DeviceList() {
  const t = useT();
  const relay = useStore(selectedRelay);
  const allDevices = useStore((s) => s.devices);
  const devices = allDevices.filter((d) => d.server === relay.server);
  const savingServers = useStore((s) => s.savingServers);
  const [presence, setPresence] = useState<DevicePresence>(() => new Map());
  useLayoutEffect(() => {
    if (savingServers || !relay.link || !relay.server) {
      setPresence(new Map());
      return;
    }
    return relay.link.watchDevices(relay.server, allDevices, setPresence);
  }, [relay.link, relay.server, allDevices, savingServers]);
  const saved = useStore((s) => s.devicesSaved);
  const saveFailed = useStore((s) => s.devicesSaveFailed);
  const sessions = useStore((s) => s.sessions);
  const busy = useStore((s) => s.draft.busy || s.savingServers);
  const preset = useStore((s) => s.draft.preset);
  const decoders = useStore((s) => s.decoders);
  const profiles = import.meta.env.VITE_RETE_PROFILES === "1"
    && profilesRegistered(api.kind, BUILD_PROFILE, EXCLUDED_MODULE_IDS);
  const dispatch = savedDeviceDispatch(profiles);
  const selectedAction = useRef(0);
  const search = useRef<HTMLInputElement>(null);
  const searchComposing = useRef(false);
  const { query, updateQuery, shown, grid, palette } = useDeviceSearch(devices, relay.server, search);
  const [removed, setRemoved] = useState<SavedDevice | null>(null);
  const web = api.kind === "web";
  // 设备行始终对应远程桌面，不跟随控制码表单的连接方式。
  const desktops = new Map(sessions.filter(isDesktop)
    .filter((s) => s.server === relay.server && s.mode === "desktop").map((s) => [s.code, s]));
  useEffect(() => {
    if (!removed) return;
    const timer = window.setTimeout(() => setRemoved(null), 6000);
    return () => clearTimeout(timer);
  }, [removed]);

  return (
    <section className="card devices" aria-labelledby="devices-title">
      <header className="card-head">
        <h2 id="devices-title" className="card-title">
          <IconLayers size={22} />{t(web ? "devices.recent" : "devices.title")}
          {devices.length > 0 && <span className="count">{devices.length}</span>}
        </h2>
        {palette}
        <button className="icon-btn" title={t("grid.add")} aria-label={t("grid.add")} disabled={busy}
          onClick={() => {
            resetDraft();
            store.goHome();
          }}><IconPlus size={24} /></button>
      </header>
      {(devices.length > 0 || query) && (
        <search className="device-search">
          <IconSearch size={19} />
          <input type="search" name="devices" ref={search} value={query} autoComplete="off" spellCheck={false}
            placeholder={t("devices.search")} aria-label={t("devices.search")}
            onChange={(e) => updateQuery(e.currentTarget.value)}
            onCompositionStart={() => { searchComposing.current = true; }}
            onCompositionEnd={() => { searchComposing.current = false; }}
            onBlur={() => { searchComposing.current = false; }}
            onKeyDown={(e) => {
              if (e.key !== "Escape" && e.key !== "Enter") return;
              if (isImeKey(e.nativeEvent, searchComposing.current)) {
                e.stopPropagation();
                return;
              }
              if (e.key === "Escape") updateQuery("");
            }} />
        </search>
      )}
      {removed?.server === relay.server && (
        <div className="undo-bar" role="status">
          <span className="ellipsis">{t("devices.removed", { name: deviceTitle(removed) })}</span>
          <button className="text-btn" onClick={() => {
            restoreDevice(removed);
            setRemoved(null);
          }}>{t("devices.undo")}</button>
        </div>
      )}
      {shown.length > 0 ? (
        <ul className="device-grid" role="list" ref={grid}>
          {shown.map((d) => (
            <DeviceItem key={`${d.server}/${d.code}`} device={d} online={presence.get(d.code)}
              session={desktops.get(d.code)} relay={relay} dispatch={dispatch}
              onOpen={(target, mode) => {
                const selection = ++selectedAction.current;
                const stillSelected = () => selection === selectedAction.current;
                return dispatchSavedDevice(dispatch, target, mode, stillSelected)
                  .then((reason) => stillSelected() ? reason : undefined);
              }}
              profile={import.meta.env.VITE_RETE_PROFILES === "1" && profiles
                ? desktopConnectionProfile([d], relay.server, d.code, preset, decoders, true)
                : undefined}
              onForget={() => {
                forgetDevice(d);
                setRemoved(d);
              }} />
          ))}
        </ul>
      ) : query ? (
        <div className="devices-empty">
          <p>{t("devices.noMatch")}</p>
          <button className="text-btn" onClick={() => {
            updateQuery("");
            search.current?.focus();
          }}>{t("devices.clearSearch")}</button>
        </div>
      ) : (
        <div className="devices-empty">
          <img src={devicesIllustration} width="252" height="158" alt="" />
          <div>
            <h3>{t("devices.none")}</h3>
            {saved && <p>{t("devices.empty")}</p>}
          </div>
        </div>
      )}
      {saveFailed && <p className="field-error" role="alert">{t("devices.saveFailed")}</p>}
      {!saved && <p className="card-foot"><IconHistory size={16} />{t("devices.hintWeb")}</p>}
    </section>
  );
}

function DeviceItem({ device, online, session, relay, dispatch, profile, onOpen, onForget }: {
  device: SavedDevice;
  online?: boolean;
  session?: RemoteSession;
  relay: RelayState;
  dispatch: SavedDeviceDispatch;
  profile?: ProfileResolution;
  onOpen: (target: SavedDeviceTarget, mode: SavedDeviceMode) => Promise<SavedDeviceBlock | undefined>;
  onForget: () => void;
}) {
  const t = useT();
  const lang = useLang();
  useSession(session);
  const vault = useVault();
  const [editing, setEditing] = useState(false);
  const renameComposing = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (expanded) actions.current?.scrollIntoView({ block: "nearest" });
  }, [expanded]);
  const title = deviceTitle(device);
  const code = fmtCode(device.code);
  const moreLabel = t("devices.actions", { name: title });
  const [feedback, setFeedback] = useState<SavedDeviceBlock>();
  const attempt = useRef(0);
  const target: SavedDeviceTarget = { device, relay };
  const current = useStore((state) => state);
  const block = (mode: SavedDeviceMode) => savedDeviceBlock(dispatch, target, mode, current);
  const open = (mode: SavedDeviceMode) => {
    const id = ++attempt.current;
    setFeedback(undefined);
    void onOpen(target, mode).then((reason) => {
      if (attempt.current === id) setFeedback(reason);
    });
  };
  const openDesktop = (event: { currentTarget: HTMLButtonElement }) => {
    event.currentTarget.focus({ preventScroll: true });
    open("desktop");
  };
  const vaultProvider = vault && vault.selected !== "off" && !vault.blocked.includes(vault.selected)
    ? vault.selected : null;
  const vaultBound = vault !== null && vaultProvider !== null &&
    vault.bindings.some((binding) => binding.provider === vaultProvider &&
      binding.server === device.server && binding.code === device.code);
  const activeDesktop = current.sessions.some((s) =>
    s.kind === "desktop" && s.state !== "closed" && sameDevice(s, device));
  const manualPairing = current.draft.code === device.code && current.draft.pairing !== "";
  const canFirstPair = vaultBound && !device.resume && !device.hostKey && !device.autoPrivacy &&
    !activeDesktop && !manualPairing;
  const firstPair = () => {
    const state = store.get();
    const fresh = state.devices.find((d) => sameDevice(d, device));
    const freshRelay = fresh && state.servers.find((r) => r.server === fresh.server);
    const selected = vault && vault.selected !== "off" && !vault.blocked.includes(vault.selected)
      ? vault.selected : null;
    if (!fresh || !freshRelay || !vault || !selected ||
        !vault.bindings.some((b) => b.provider === selected && b.server === fresh.server && b.code === fresh.code) ||
        fresh.resume || fresh.hostKey || fresh.autoPrivacy) return;
    if (state.draft.code === fresh.code && state.draft.pairing !== "") return;
    if (state.sessions.some((s) => s.kind === "desktop" && s.state !== "closed" && sameDevice(s, fresh))) return;
    const nextTarget: SavedDeviceTarget = { device: fresh, relay: freshRelay };
    const reason = savedDeviceBlock(dispatch, nextTarget, "desktop", state);
    const emptyPairing = state.draft.code === fresh.code && state.draft.pairing === "";
    if (reason !== undefined && !(reason === "pairing" && emptyPairing)) return;
    const quality = dispatch.quality(state, fresh, "desktop");
    if (!quality) return;
    void openSession(fresh.code, quality, { server: fresh.server, vault: true });
  };
  const keyboard = useDeviceKeyboard(device, openDesktop);
  const platform = session?.hostPlatform ?? devicePlatform(device.os);
  const windowsOrMac = platform === "windows" || platform === "mac";
  // 有些 Linux 发行版的名称识别不出来。实际请求要等对方报告支持静音。
  const isComputer = platform !== "android" && platform !== "ios";
  const Icon = DEVICE_ICONS[platform];
  const preset = device.quality && matchPreset(device.quality);
  const status = session
    ? session.state === "live" ? t("devices.open") : sessionStateText(session)
    : relativeTime(device.lastUsed, Date.now(), "en");
  const quality = profile === undefined && !session && device.quality && (preset ? presetName(preset) : t("connect.customQuality"));
  const subtitle = [status, quality].filter(Boolean).join(" · ");
  const presenceLabel = !session && online !== undefined ? t(online ? "devices.online" : "devices.offline") : undefined;
  const detail = [
    t("connect.desktop"), title, presenceLabel, device.name !== title && device.name, device.os, code !== title && code, subtitle,
  ].filter(Boolean).join(" · ");
  const meta = (
    <span className="device-sub">
      {session ? (
        <span className={`dot ${session.state}`} aria-hidden="true" />
      ) : presenceLabel && (
        <span className={`dot ${online ? "online" : "offline"}`} role="img" aria-label={presenceLabel} title={presenceLabel} />
      )}
      {!session && windowsOrMac && device.autoPrivacy && (
        <span className="device-pref-icon" title={t("devices.autoPrivacy")}>
          <IconShield size={14} /><span className="visually-hidden">{t("devices.autoPrivacy")}</span>
        </span>
      )}
      {!session && isComputer && device.autoHostMute && (
        <span className="device-pref-icon" title={t("devices.autoHostMute")}>
          <IconVolumeOff size={14} /><span className="visually-hidden">{t("devices.autoHostMute")}</span>
        </span>
      )}
      <span>{code}</span>
      {subtitle && <span className="ellipsis">· {subtitle}</span>}
    </span>
  );
  const summary = (
    <>
      <span className="avatar"><Icon size={19} /></span>
      <span className="device-meta">
        {editing ? (
          <input className="device-rename" autoFocus defaultValue={title} maxLength={60} aria-label={t("devices.rename")}
            autoComplete="off" spellCheck={false} enterKeyHint="done"
            onFocus={(e) => e.currentTarget.select()}
            onCompositionStart={() => { renameComposing.current = true; }}
            onCompositionEnd={() => { renameComposing.current = false; }}
            onKeyDown={(e) => {
              if (e.key !== "Escape" && e.key !== "Enter") return;
              e.stopPropagation();
              if (isImeKey(e.nativeEvent, renameComposing.current)) return;
              if (e.key === "Escape") e.currentTarget.value = title;
              e.preventDefault();
              e.currentTarget.blur();
            }}
            onBlur={(e) => {
              renameComposing.current = false;
              if (e.currentTarget.value !== title) renameDevice(device, e.currentTarget.value);
              setEditing(false);
            }} />
        ) : (
          <>
            <span className="visually-hidden">{t("connect.desktop")} </span>
            <span className="device-name ellipsis">{title}</span>
            {device.os && <span className="visually-hidden">{device.os}</span>}
          </>
        )}
        {meta}
      </span>
    </>
  );
  return (
    <li className={`device-item ${session ? "open" : ""}`}
      // 按下时先别让上一行失焦收起：列表会移动，松手时可能点不到原来的按钮。
      // 点击标签时也要等浏览器把焦点交给开关。
      onMouseDown={(e) => {
        if (e.target instanceof Element && e.target.closest("button, label")) e.preventDefault();
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setExpanded(false);
      }}
      onKeyDown={(e) => {
        if (expanded && e.key === "Escape") {
          setExpanded(false);
          more.current?.focus();
        }
      }}>
      {editing ? (
        <div className="device-main">{summary}</div>
      ) : (
        <button type="button" className="device-main device-open" title={detail}
          {...keyboard}
          disabled={!!block("desktop")} onClick={openDesktop}>
          {summary}
        </button>
      )}
      {isComputer && (
        <button type="button" className="icon-btn" disabled={!!block("terminal")} title={t("devices.terminal")}
          aria-label={`${t("connect.openTerminal")} · ${title}`} onClick={() => open("terminal")}>
          <IconTerminal size={17} />
        </button>
      )}
      <button type="button" ref={more} className="icon-btn more" aria-label={moreLabel} title={moreLabel}
        aria-expanded={expanded} onClick={(e) => {
          e.currentTarget.focus({ preventScroll: true });
          setExpanded(!expanded);
        }}><IconMore size={21} /></button>
      {import.meta.env.VITE_RETE_PROFILES === "1" && profile !== undefined && (!session || session.state === "closed") && (
        <div style={{ flexBasis: "100%", minWidth: 0 }}>
          <ConnectionProfile profile={profile} lang={getLang()} />
        </div>
      )}
      {feedback && <p className="field-error saved-device-feedback" role="status">{savedDeviceReason(feedback)}</p>}
      {expanded && (
        <div className="device-actions" ref={actions}>
          <SavedDeviceActions block={block} onOpen={open} />
          {canFirstPair && vaultProvider !== null && (
            <button type="button" data-testid="vault-first-pair" onClick={firstPair}>
              {lang === "ko"
                ? `${vaultProvider === "onePassword" ? "1Password" : "Bitwarden"}로 첫 페어링`
                : `First pair with ${vaultProvider === "onePassword" ? "1Password" : "Bitwarden"}`}
            </button>
          )}
          {isComputer && (
            <div className="device-preferences">
              {windowsOrMac && (
                <ToggleRow
                  title={t("devices.autoPrivacy")}
                  desc={t("devices.autoPrivacyHint")}
                  checked={device.autoPrivacy === true}
                  onChange={(on) => setAutoPrivacy(device, on)}
                />
              )}
              <ToggleRow
                title={t("devices.autoHostMute")}
                desc={t("devices.autoHostMuteHint")}
                checked={device.autoHostMute === true}
                onChange={(on) => setAutoHostMute(device, on)}
              />
            </div>
          )}
          <button type="button" onClick={() => { setExpanded(false); setEditing(true); }}><IconPencil size={16} />{t("devices.rename")}</button>
          <button type="button" onClick={onForget}><IconTrash size={16} />{t("devices.forget")}</button>
        </div>
      )}
    </li>
  );
}
