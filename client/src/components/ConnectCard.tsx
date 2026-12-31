// 一个表单、一个提交入口。切换标签时保留草稿，切换目标时绝不复用上一台设备的配对码。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { BUILD_PROFILE, EXCLUDED_MODULE_IDS } from "virtual:rete-module-routes";
import { cancelConnect, openSession, openTerminal, resetDraft } from "../lib/actions";
import { watchLocalScreen } from "../lib/local-screen";
import { api } from "../lib/api";
import { bestCodec } from "../lib/codec";
import { loadConnectionChoice, saveConnectionChoice } from "../lib/connectionChoice";
import {
  codeDigits, extensionResolution, followsScreen, ORIENTATIONS, oriented, pasteCodes, requestsPairing,
  resolutionPresets, screenResolution, validControlCode, validPairing, type Orientation, type ResolutionDraft,
} from "../lib/connection-form";
import { deviceTitle, sameDevice } from "../lib/devices";
import { getLang, useT, type MsgKey } from "../lib/i18n";
import { isImeKey } from "../lib/ime-key";
import { problemText } from "../lib/messages";
import { CODEC_LABEL, DEFAULT_PRESET, PRESETS, presetDesc, presetName, presetSettings } from "../lib/presets";
import { viewOnlyPending } from "../lib/saved-device-actions";
import { selectedRelay, store, useStore } from "../lib/store";
import { tabsEnabled } from "../lib/tab-close";
import { isTabLimitProblem, tabLimitReached } from "../lib/tab-limit";
import { IconAppWindow, IconArrowRight, IconChevron, IconClipboard, IconClose, IconExtension, IconEye, IconInfo, IconMonitor, IconServer, IconTerminal, IconWarn } from "./Icons";
import { ConnectionProfile, desktopConnectionProfile, profilesRegistered } from "./ConnectionProfile";
import { GlassSelect, LiquidChoices } from "./LiquidGlass";
import { savedDeviceReason } from "./SavedDeviceActions";
import { TabCapacity } from "./TabCapacity";
import { connectionModeAvailable } from "../modules/connectionModes";
import { ExtensionPositionPicker } from "../modules/lazy";
import crystal from "./crystal.svg";
import "./compactConnect.css";

const MODES = [
  ["desktop", IconMonitor], ["viewOnly", IconEye], ["extension", IconExtension], ["application", IconAppWindow], ["terminal", IconTerminal],
] as const;

const COMPACT_PILL_LABEL = {
  desktop: ["데스크탑", "Desktop"],
  viewOnly: ["보기 전용", "View only"],
  extension: ["화면 확장", "Extend screen"],
  application: ["앱 창", "App window"],
} as const;

const REDESIGN = import.meta.env.VITE_RETE_REDESIGN === "1";
const initialDraft = store.get().draft;

function imeComposition(composing: { current: boolean }) {
  if (!REDESIGN) return {};
  return {
    onCompositionStart: () => { composing.current = true; },
    onCompositionEnd: () => { composing.current = false; },
    onBlur: () => { composing.current = false; },
    onKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter" && isImeKey(e.nativeEvent, composing.current)) e.preventDefault();
    },
  };
}

function ResolutionFields() {
  const t = useT();
  const { resolution, resolutionError, busy } = useStore((s) => s.draft);
  const [screen, setScreen] = useState(screenResolution);
  const fields = useRef<HTMLDetailsElement>(null);
  useEffect(() => watchLocalScreen(setScreen), []);
  useEffect(() => {
    const root = fields.current;
    if (!root || !resolutionError) return;
    root.open = true;
    const target = root.querySelector<HTMLInputElement>("input:invalid")
      ?? root.querySelector<HTMLInputElement>("input[type=number]")
      ?? root.querySelector<HTMLInputElement>("input[value=custom]");
    target?.focus();
  }, [resolutionError]);
  const change = (patch: Partial<ResolutionDraft>) =>
    store.patchDraft({ resolution: { ...resolution, ...patch }, resolutionError: false });
  const presets = resolutionPresets(screen);
  const size = extensionResolution(resolution, screen);
  const follow = followsScreen(resolution);
  const orientation = follow ? "follow" : size && (size.width > size.height ? "landscape" : "portrait");
  const custom = (s: typeof screen) => ({ width: String(s.width), height: String(s.height) });
  const values = follow && size ? custom(size) : resolution;
  const chooseOrientation = (mode: Orientation) => {
    if (resolution.local) change({ landscape: mode === "follow" ? undefined : mode === "landscape" });
    else if (mode === "follow") change({ followCustom: true });
    else if (size) change({ followCustom: false, ...custom(oriented(size, mode === "landscape")) });
  };
  return (
    <details className="resolution-field" ref={fields} onToggle={(e) => {
      if (!e.currentTarget.open && resolutionError) store.patchDraft({ resolutionError: false });
    }}>
      <summary>
        <span>{t("extension.resolution")}</span>
        <span className="codec-hint">
          {size ? `${follow ? `${t("extension.follow")} · ` : ""}${size.width} × ${size.height} px` : t("extension.custom")}
        </span>
        <IconChevron size={19} />
      </summary>
      <div className="resolution-options">
        <LiquidChoices count={2} index={resolution.local ? 0 : 1} disabled={busy} aria-describedby={resolutionError ? "resolution-error" : undefined}>
          <legend className="visually-hidden">{t("extension.resolution")}</legend>
          {(["local", "custom"] as const).map((value) => (
            <label key={value}>
              <input type="radio" name="resolution" value={value} checked={resolution.local === (value === "local")}
                onChange={() => change({
                  local: value === "local",
                  ...(value === "custom" && !resolution.width && !resolution.height && custom(size ?? presets[0] ?? screen)),
                })} />
              <span>{t(`extension.${value}`)}</span>
            </label>
          ))}
        </LiquidChoices>
        {size && size.width !== size.height && (
          <LiquidChoices count={ORIENTATIONS.length} index={ORIENTATIONS.findIndex((o) => o === orientation)} disabled={busy}>
            <legend className="visually-hidden">{t("extension.orientation")}</legend>
            {ORIENTATIONS.map((mode) => (
              <label key={mode}>
                <input type="radio" name="orientation" value={mode} checked={orientation === mode}
                  onChange={() => chooseOrientation(mode)} />
                <span>{t(`extension.${mode}`)}</span>
              </label>
            ))}
          </LiquidChoices>
        )}
      </div>
      {!resolution.local && (
        <div className="resolution-size">
          {presets.length > 0 && (
            <label htmlFor="extension-preset">
              {t("extension.presets")}
              <GlassSelect id="extension-preset" name="extension-preset" disabled={busy}
                value={presets.findIndex((p) => p.width === size?.width && p.height === size.height)}
                onChange={(e) => change({ ...custom(presets[Number(e.currentTarget.value)]), followCustom: false })}>
                <option value={-1} disabled hidden>{t("extension.custom")}</option>
                {presets.map((p, i) => (
                  <option key={`${p.width}x${p.height}`} value={i}>
                    {p.width} × {p.height}
                    {p.width !== p.height && ` · ${t(p.width > p.height ? "extension.landscape" : "extension.portrait")}`}
                    {Math.max(p.width, p.height) === Math.max(screen.width, screen.height) && ` · ${t("extension.native")}`}
                  </option>
                ))}
              </GlassSelect>
            </label>
          )}
          {(["width", "height"] as const).map((key) => (
            <label key={key} htmlFor={`extension-${key}`}>
              {t(`extension.${key}`)}
              <input id={`extension-${key}`} name={key} type="number" inputMode="numeric" min={320} max={8192} step={1}
                disabled={busy} required value={values[key]} aria-invalid={resolutionError}
                aria-describedby={resolutionError ? "resolution-error" : undefined}
                onChange={(e) => change({ width: values.width, height: values.height, [key]: e.currentTarget.value, followCustom: false })} />
            </label>
          ))}
        </div>
      )}
      {resolutionError
        ? <p className="field-error" id="resolution-error" role="alert">{t("extension.invalid")}</p>
        : <p className="field-hint">{t("extension.off")}</p>}
    </details>
  );
}

const useProfileChoice = import.meta.env.VITE_RETE_PROFILES === "1"
  ? function useDesktopProfileChoice(enabled: boolean, server: string, code: string) {
      const target = enabled ? JSON.stringify([server, code]) : null;
      const [globalTarget, setGlobalTarget] = useState<string | null>(null);
      useEffect(() => {
        setGlobalTarget(null);
      }, [target]);
      return {
        useSaved: globalTarget === null || globalTarget !== target,
        onUseSaved: (saved: boolean) => setGlobalTarget(saved ? null : target),
      };
    }
  : () => null;

const useBelowTabLimit = import.meta.env.VITE_RETE_TABS === "1"
  ? () => useStore((s) => tabsEnabled() && !tabLimitReached(s.sessions, false))
  : () => false;

export function ConnectCard({ compact = false }: { compact?: boolean } = {}) {
  const t = useT();
  const lang = getLang();
  const pick = (ko: string, en: string) => (lang === "ko" ? ko : en);
  const { code, preset, mode, pairing, busy, error, resolution, resolutionError } = useStore((s) => s.draft);
  const modes = REDESIGN ? MODES.filter(([value]) => connectionModeAvailable(value)) : MODES;
  const modeAvailable = !REDESIGN || connectionModeAvailable(mode);
  const terminal = mode === "terminal";
  const application = mode === "application";
  const homeFocus = useStore((s) => s.homeFocus);
  const servers = useStore((s) => s.servers);
  const saving = useStore((s) => s.savingServers);
  const relay = useStore(selectedRelay);
  const sessions = useStore((s) => s.sessions);
  const subscribe = useCallback((notify: () => void) => {
    const cleanup = sessions.flatMap((s) => mode === "viewOnly" && s.kind === "desktop"
      && sameDevice(s, { server: relay.server, code }) ? [s.subscribe(notify)] : []);
    return () => { for (const off of cleanup) off(); };
  }, [sessions, mode, relay.server, code]);
  const getPending = () => viewOnlyPending(sessions, { server: relay.server, code }, mode);
  const modePending = useSyncExternalStore(subscribe, getPending, getPending);
  const online = !!relay.server && relay.status.state === "connected";
  const serverProblem = relay.problem;
  const decoders = useStore((s) => s.decoders);
  const codec = bestCodec(decoders);
  const known = useStore((s) => s.devices.find((d) => d.server === relay.server && d.code === code));
  const profiles = import.meta.env.VITE_RETE_PROFILES === "1" && mode === "desktop"
    && profilesRegistered(api.kind, BUILD_PROFILE, EXCLUDED_MODULE_IDS);
  const choice = useProfileChoice(profiles, relay.server, code);
  const useSaved = import.meta.env.VITE_RETE_PROFILES === "1" && (choice?.useSaved ?? true);
  const savedProfile = import.meta.env.VITE_RETE_PROFILES === "1" && profiles
    ? desktopConnectionProfile(known ? [known] : [], relay.server, code, preset, decoders, true)
    : null;
  const profile = import.meta.env.VITE_RETE_PROFILES === "1" && profiles && !useSaved
    ? desktopConnectionProfile([], relay.server, code, preset, decoders, false)
    : savedProfile;
  const codeInput = useRef<HTMLInputElement>(null);
  const pairingInput = useRef<HTMLInputElement>(null);
  const codeComposing = useRef(false);
  const pairingComposing = useRef(false);
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const pairingToggleRef = useRef<HTMLButtonElement>(null);
  const focusPairingOnOpen = useRef(false);
  const lastDesktopMode = useRef<"desktop" | "viewOnly" | "extension" | "application">("desktop");
  const [feedback, setFeedback] = useState<MsgKey | null>(null);
  const [pairingError, setPairingError] = useState(false);
  const [editingPairing, setEditingPairing] = useState(false);
  const [pairingOpen, setPairingOpen] = useState(false);
  const pairingProblem = requestsPairing(error?.kind);
  const showPairing = pairingProblem || !!pairing || editingPairing || pairingOpen;
  const invalidCode = feedback === "connect.invalid" || error?.kind === "invalidCode";
  const belowTabLimit = useBelowTabLimit();
  const showError = error && error.kind !== "pairingRequired" && !(error.kind === "pairingFailed" && pairing)
    && !(import.meta.env.VITE_RETE_TABS === "1" && belowTabLimit && isTabLimitProblem(error));

  useEffect(() => {
    if (!REDESIGN) return;
    const current = store.get().draft;
    if (current !== initialDraft || current.code || current.pairing || current.busy || current.error || current.resolutionError
      || current.mode !== "desktop" || current.preset !== DEFAULT_PRESET) return;
    const saved = loadConnectionChoice();
    if (!saved) return;
    const nextMode = saved.mode && saved.mode !== current.mode
      && (!REDESIGN || connectionModeAvailable(saved.mode)) ? saved.mode : null;
    const nextPreset = saved.preset && saved.preset !== current.preset ? saved.preset : null;
    if (nextMode || nextPreset) {
      store.patchDraft({ ...(nextMode ? { mode: nextMode } : {}), ...(nextPreset ? { preset: nextPreset } : {}) });
    }
  }, []);

  // 只在进入主页、取消或连接失败时聚焦。编辑控制码导致配对栏收起时，不能再选中刚输入的数字。
  useEffect(() => {
    setFeedback(null);
    setPairingError(false);
    setEditingPairing(false);
    if (busy) return;
    // 触屏首屏不主动弹出数字键盘，给模式选择和设备列表留出空间。
    if (homeFocus === 0 && !store.get().draft.error && matchMedia("(pointer: coarse)").matches) return;
    const input = pairingInput.current ?? codeInput.current;
    input?.focus();
    input?.select();
  }, [homeFocus, busy]);

  // Focus the input after manually expanding the pairing bar; on close, return focus to the toggle button next to the title.
  useEffect(() => {
    if (!showPairing || !focusPairingOnOpen.current) return;
    focusPairingOnOpen.current = false;
    pairingInput.current?.focus();
  }, [showPairing, busy]);

  // Compact layout: remember the last used desktop-class mode; auto-expand advanced settings when resolution validation fails.
  useEffect(() => {
    if (mode !== "terminal") lastDesktopMode.current = mode as typeof lastDesktopMode.current;
  }, [mode]);

  useEffect(() => {
    if (compact && resolutionError && advancedRef.current) advancedRef.current.open = true;
  }, [compact, resolutionError]);

  const changeCode = (next: string, nextPairing = "") => {
    setFeedback(null);
    setPairingError(false);
    setEditingPairing(false);
    store.patchDraft({ code: next, pairing: nextPairing, error: null });
  };

  const paste = (text: string, start: number, end: number) => {
    const next = pasteCodes(text, code, start, end);
    if (next) changeCode(next.code, next.pairing);
    else setFeedback("connect.pasteInvalid");
    codeInput.current?.focus();
  };

  const readClipboard = async () => {
    const draft = store.get().draft;
    try {
      const text = await api.localClipboardText();
      // 授权剪贴板期间用户可能已经换了目标或离开主页。
      if (codeInput.current && draft === store.get().draft) paste(text, 0, code.length);
    } catch {
      if (!codeInput.current || draft !== store.get().draft) return;
      setFeedback("connect.pasteDenied");
      codeInput.current?.focus();
    }
  };

  const connect = () => {
    if (busy || saving || !online || modePending) return;
    if (!modeAvailable) return;
    if (feedback === "connect.pasteInvalid") {
      codeInput.current?.select();
      return;
    }
    if (!validControlCode(code)) {
      setFeedback("connect.invalid");
      codeInput.current?.focus();
      return;
    }
    if ((pairingProblem || pairing) && !validPairing(pairing)) {
      setPairingError(true);
      pairingInput.current?.focus();
      return;
    }
    setFeedback(null);
    const options = { pairing: pairing || null };
    if (terminal) void openTerminal(code, options);
    else if (import.meta.env.VITE_RETE_PROFILES === "1" && profiles) {
      const current = store.get();
      const target = selectedRelay(current);
      if (target.server !== relay.server || target.status.state !== "connected" || current.savingServers ||
          current.draft.busy || current.draft.mode !== mode || current.draft.code !== code ||
          current.draft.pairing !== pairing) return;
      const next = desktopConnectionProfile(current.devices, target.server, code, current.draft.preset, current.decoders, useSaved);
      if (next) void openSession(code, next.quality, { ...options, mode });
    } else if (codec) void openSession(code, presetSettings(preset, codec), { ...options, mode });
  };

  const togglePairing = () => {
    if (busy || pairingProblem) return;
    if (showPairing) {
      setEditingPairing(false);
      setPairingOpen(false);
      setPairingError(false);
      store.patchDraft({ pairing: "" });
      pairingToggleRef.current?.focus();
    } else {
      focusPairingOnOpen.current = true;
      setPairingOpen(true);
    }
  };
  const pairingToggle = REDESIGN ? (
    <button type="button" ref={pairingToggleRef} className="pairing-toggle" aria-expanded={showPairing}
      aria-controls="connect-pairing-field" disabled={busy || pairingProblem} onClick={togglePairing}>
      {showPairing ? pick("- 페어링", "- Pairing") : pick("+ 페어링", "+ Pairing")}
    </button>
  ) : null;
  const tailscaleLink = REDESIGN && api.kind === "desktop" && api.serverSettings?.tailscalePeers ? (
    <button type="button" className="tailscale-link" data-testid="tailscale-link" disabled={busy || saving}
      title={pick("Tailscale 중계 서버 추가", "Add a Tailscale relay")} onClick={() => store.openSettings("tailscale")}>
      Tailscale
    </button>
  ) : null;

  if (compact) {
    const pillModes = modes.filter(([value]) => value in COMPACT_PILL_LABEL);
    const cliAvailable = modes.some(([value]) => value === "terminal");
    const restoreDesktop = (): typeof mode => {
      const target = lastDesktopMode.current;
      return ((!REDESIGN || connectionModeAvailable(target)) ? target : "desktop") as typeof mode;
    };
    const changeMode = (value: typeof mode) => {
      store.patchDraft({ mode: value, resolutionError: false, ...(!pairingProblem && { error: null }) });
      if (REDESIGN) saveConnectionChoice({ mode: value, preset: store.get().draft.preset });
    };
    const submitDisabled = busy || saving || !online || modePending || !modeAvailable || (profiles ? !profile : !terminal && !codec);
    return (
      <section className="card connect-card compact-connect" aria-labelledby="connect-title">
        <div className={`compact-head${REDESIGN ? " with-pairing" : ""}`}>
          <span className="compact-head-icon" aria-hidden><IconMonitor size={19} /></span>
          <h1 className="compact-title" id="connect-title">{pick("다른 PC에 연결", "Connect to another PC")}</h1>
          {tailscaleLink}
          {pairingToggle}
        </div>
        <form className="connect-form compact-form" method="post" noValidate onSubmit={(e) => {
          e.preventDefault();
          if (REDESIGN && (codeComposing.current || pairingComposing.current)) return;
          connect();
        }}>
          {import.meta.env.VITE_RETE_TABS === "1" && tabsEnabled() && <TabCapacity />}
          <div className="compact-code-row">
            <div className={`compact-code ${invalidCode ? "invalid" : ""}`}>
              <label className="visually-hidden" htmlFor="connect-code">{pick("6자리 제어 코드", "6-digit control code")}</label>
              <input id="connect-code" ref={codeInput} name="code" type="text" inputMode="numeric" autoComplete="off"
                required maxLength={6} spellCheck={false} enterKeyHint="go" value={code} disabled={busy}
                {...imeComposition(codeComposing)}
                placeholder={pick("6자리 제어 코드", "6-digit control code")} aria-invalid={invalidCode}
                aria-describedby={feedback ? "code-feedback" : showError && !pairingProblem ? "connect-error" : undefined}
                onPaste={(e) => {
                  e.preventDefault();
                  const { selectionStart, selectionEnd } = e.currentTarget;
                  paste(e.clipboardData.getData("text"), selectionStart ?? 0, selectionEnd ?? code.length);
                }}
                onChange={(e) => {
                  const next = codeDigits(e.currentTarget.value);
                  if (next !== code || feedback) changeCode(next);
                }} />
              {code ? (
                <button type="button" className="compact-clear" disabled={busy} title={t("connect.clear")} aria-label={t("connect.clear")}
                  onClick={() => {
                    setFeedback(null);
                    setPairingError(false);
                    setEditingPairing(false);
                    resetDraft();
                    codeInput.current?.focus();
                  }}><IconClose size={16} /></button>
              ) : (
                <button type="button" className="compact-paste" disabled={busy} title={t("connect.paste")} aria-label={t("connect.paste")} onClick={readClipboard}>
                  <IconClipboard size={16} />
                </button>
              )}
            </div>
            <button type="submit" className="compact-submit" aria-busy={busy} disabled={submitDisabled}
              title={t(busy ? "connect.busy" : "connect.go")} aria-label={t(busy ? "connect.busy" : "connect.go")}>
              {busy ? <span className="spinner" /> : <IconArrowRight size={22} strokeWidth={2.2} />}
            </button>
          </div>
          {feedback && <p className="field-error" role="alert" id="code-feedback">{t(feedback)}</p>}

          {showPairing && (
            <div className="field pairing-field" id="connect-pairing-field">
              <label className="field-label" htmlFor="connect-pairing">{t("connect.pairing")}</label>
              <input id="connect-pairing" name="pairing" className="pairing-input" ref={pairingInput} value={pairing}
                required={pairingProblem} inputMode="numeric" autoComplete="off" placeholder="000 000" disabled={busy} enterKeyHint="go"
                {...imeComposition(pairingComposing)}
                aria-invalid={pairingError || (error?.kind === "pairingFailed" && !pairing)}
                aria-describedby={!pairingError && showError && pairingProblem ? "connect-error" : "connect-pairing-hint"}
                onChange={(e) => {
                  setEditingPairing(true);
                  setPairingError(false);
                  store.patchDraft({ pairing: codeDigits(e.currentTarget.value).slice(0, 6) });
                }} />
              {pairingError ? (
                <p className="field-error" id="connect-pairing-hint" role="alert">{t("connect.pairingLength")}</p>
              ) : !showError || !pairingProblem ? (
                <p className="field-hint" id="connect-pairing-hint">{t("connect.pairingHint")}</p>
              ) : null}
            </div>
          )}
          {showError && (
            <div className="alert bad" id="connect-error" role="alert">
              <IconWarn size={16} /><span className="alert-text">{problemText(error)}</span>
            </div>
          )}

          <div className="compact-segment" role="group" aria-label={pick("연결 방식", "Connection type")}>
            <button type="button" className={!terminal ? "is-active" : ""} aria-pressed={!terminal} disabled={busy}
              onClick={() => { if (terminal) changeMode(restoreDesktop()); }}>
              {pick("원격 데스크탑", "Remote Desktop")}
            </button>
            {cliAvailable && (
              <button type="button" className={terminal ? "is-active" : ""} aria-pressed={terminal} disabled={busy}
                onClick={() => { if (!terminal) changeMode("terminal" as typeof mode); }}>
                {pick("원격 CLI", "Remote CLI")}
              </button>
            )}
          </div>

          <div className={`compact-pills ${terminal ? "is-muted" : ""}`} role="group" aria-label={t("connect.mode")}>
            {pillModes.map(([value, Icon]) => (
              <button key={value} type="button" className={mode === value ? "is-selected" : ""} aria-pressed={mode === value}
                title={t(`connect.${value}`)} disabled={busy} onClick={() => { if (mode !== value) changeMode(value); }}>
                <Icon size={15} />
                <span>{COMPACT_PILL_LABEL[value as keyof typeof COMPACT_PILL_LABEL][lang === "ko" ? 0 : 1]}</span>
              </button>
            ))}
          </div>

          {mode === "extension" && (
            <div className="compact-extension">
              <ResolutionFields />
              <ExtensionPositionPicker value={resolution.position} disabled={busy}
                onChange={(position) => store.patchDraft({ resolution: { ...resolution, position } })} />
            </div>
          )}

          <details className="compact-advanced" ref={advancedRef}>
            <summary>
              <span>{pick("고급 설정", "Advanced settings")}</span>
              <IconChevron size={19} />
            </summary>
            <div className="compact-advanced-body">
              {servers.length > 1 && (
                <div className="field">
                  <div className="field-label">
                    <label htmlFor="connect-relay">{t("server.title")}</label>
                    <button type="button" className="text-btn" onClick={() => store.openSettings("server")}>{t("server.manage")}</button>
                  </div>
                  <GlassSelect icon={IconServer} id="connect-relay" name="relay" disabled={busy || saving}
                    value={relay.server} onChange={(e) => {
                      store.selectServer(e.currentTarget.value);
                      setFeedback(null);
                      setPairingError(false);
                      setEditingPairing(false);
                    }}>
                    {servers.map((r, i) => (
                      <option key={r.server} value={r.server}>
                        {[i === 0 ? t("server.primary") : r.name, r.server].filter(Boolean).join(" · ")}
                      </option>
                    ))}
                  </GlassSelect>
                </div>
              )}
              {terminal ? (
                <div className="terminal-explainer"><IconInfo size={20} /><p>{t("connect.terminalTip")}</p></div>
              ) : (
                <div className="field quality-field">
                  <div className="field-label">
                    <span id="quality-title">{t("connect.quality")}</span>
                    {!profiles && codec && <span className="codec-hint">{t("connect.prefer", { codec: CODEC_LABEL[codec] })}</span>}
                  </div>
                  {import.meta.env.VITE_RETE_PROFILES === "1" && profiles && (
                    <ConnectionProfile profile={profile} lang={getLang()} disabled={busy || saving}
                      canRestore={savedProfile?.source === "device"}
                      onUseSaved={choice?.onUseSaved} />
                  )}
                  {(!profiles || profile?.source === "global") && <>
                    <LiquidChoices className="presets" count={PRESETS.length} index={PRESETS.findIndex((p) => p.id === preset)}
                      disabled={busy} aria-labelledby="quality-title">
                      {PRESETS.map(({ id }) => (
                        <label key={id} title={presetDesc(id)}>
                          <input type="radio" name="quality" value={id} checked={preset === id}
                            onChange={() => {
                              store.patchDraft({ preset: id });
                              if (REDESIGN) saveConnectionChoice({ mode: store.get().draft.mode, preset: id });
                            }} />
                          <span>{presetName(id)}</span>
                        </label>
                      ))}
                    </LiquidChoices>
                    <p className="field-hint" aria-live="polite"><span key={mode + preset}>
                      {application ? t("connect.applicationTip") : mode === "viewOnly" ? t("connect.viewOnlyTip") : presetDesc(preset)}
                    </span></p>
                  </>}
                </div>
              )}
            </div>
          </details>

          {busy && <button type="button" className="ghost-btn large compact-cancel" onClick={cancelConnect}>{t("connect.cancel")}</button>}
          {modePending && <p className="field-hint" role="status">{savedDeviceReason("modePending")}</p>}
          {!online && (
            <div className="server-note" role="status">
              <span>{serverProblem ? `${problemText(serverProblem)} · ${t("server.retrying")}` : t("connect.waitServer")}</span>
              <button type="button" className="text-btn" onClick={() => store.openSettings("server")}>{t("settings.server")}</button>
            </div>
          )}
        </form>
      </section>
    );
  }

  return (
    <section className="card connect-card" aria-labelledby="connect-title">
      <div className={`connect-heading${REDESIGN ? " with-pairing" : ""}`}>
        <h1 className="card-title" id="connect-title">{t("connect.title")}</h1>
        {tailscaleLink}
        {pairingToggle}
        <div className={`crystal-mark ${busy ? "busy" : ""}`} aria-hidden>
          <img src={crystal} alt="" draggable={false} />
          <img src={crystal} alt="" draggable={false} />
        </div>
      </div>
      <form className="connect-form" method="post" noValidate onSubmit={(e) => {
        e.preventDefault();
        if (REDESIGN && (codeComposing.current || pairingComposing.current)) return;
        connect();
      }}>
        {import.meta.env.VITE_RETE_TABS === "1" && tabsEnabled() && <TabCapacity />}
        {servers.length > 1 && (
          <div className="field">
            <div className="field-label">
              <label htmlFor="connect-relay">{t("server.title")}</label>
              <button type="button" className="text-btn" onClick={() => store.openSettings("server")}>{t("server.manage")}</button>
            </div>
            <GlassSelect icon={IconServer} id="connect-relay" name="relay" disabled={busy || saving}
              value={relay.server} onChange={(e) => {
                store.selectServer(e.currentTarget.value);
                setFeedback(null);
                setPairingError(false);
                setEditingPairing(false);
              }}>
              {servers.map((r, i) => (
                <option key={r.server} value={r.server}>
                  {[i === 0 ? t("server.primary") : r.name, r.server].filter(Boolean).join(" · ")}
                </option>
              ))}
            </GlassSelect>
          </div>
        )}
        <LiquidChoices className="modes" count={modes.length} index={modes.findIndex(([id]) => id === mode)} disabled={busy}>
          <legend className="visually-hidden">{t("connect.mode")}</legend>
          {modes.map(([value, Icon]) => (
            <label key={value} title={t(`connect.${value}`)}>
              <input type="radio" name="mode" value={value} checked={mode === value} aria-label={t(`connect.${value}`)}
                onChange={() => {
                  store.patchDraft({ mode: value, resolutionError: false, ...(!pairingProblem && { error: null }) });
                  if (REDESIGN) saveConnectionChoice({ mode: value, preset: store.get().draft.preset });
                }} />
              <span><Icon size={24} /><span className="mode-long">{t(`connect.${value}`)}</span>
                <span className="mode-short">{t(`connect.short.${value}`)}</span></span>
            </label>
          ))}
        </LiquidChoices>

        <div className="field">
          <div className="field-label">
            <label htmlFor="connect-code">{t("connect.code")}</label>
            {known && <span className="field-known ellipsis">{t("devices.known", { name: deviceTitle(known) })}</span>}
          </div>
          <div className={`code-entry ${invalidCode ? "invalid" : ""}`}>
            <input id="connect-code" ref={codeInput} name="code" type="text" inputMode="numeric" autoComplete="off"
              required maxLength={6} spellCheck={false} enterKeyHint="go" value={code} disabled={busy}
              {...imeComposition(codeComposing)}
              placeholder={t("connect.placeholder")} aria-invalid={invalidCode}
              aria-describedby={feedback ? "code-feedback" : showError && !pairingProblem ? "connect-error" : undefined}
              onPaste={(e) => {
                e.preventDefault();
                const { selectionStart, selectionEnd } = e.currentTarget;
                paste(e.clipboardData.getData("text"), selectionStart ?? 0, selectionEnd ?? code.length);
              }}
              onChange={(e) => {
                const next = codeDigits(e.currentTarget.value);
                if (next !== code || feedback) changeCode(next);
              }} />
            {code ? (
              <button type="button" className="icon-btn" disabled={busy} title={t("connect.clear")} aria-label={t("connect.clear")}
                onClick={() => {
                  setFeedback(null);
                  setPairingError(false);
                  setEditingPairing(false);
                  resetDraft();
                  codeInput.current?.focus();
                }}><IconClose size={18} /></button>
            ) : (
              <button type="button" className="paste-btn" disabled={busy} onClick={readClipboard}>
                <IconClipboard size={15} />{t("connect.paste")}
              </button>
            )}
          </div>
          {feedback && <p className="field-error" role="alert" id="code-feedback">{t(feedback)}</p>}
        </div>

        {showPairing && (
          <div className="field pairing-field" id="connect-pairing-field">
            <label className="field-label" htmlFor="connect-pairing">{t("connect.pairing")}</label>
            <input id="connect-pairing" name="pairing" className="pairing-input" ref={pairingInput} value={pairing}
              required={pairingProblem} inputMode="numeric" autoComplete="off" placeholder="000 000" disabled={busy} enterKeyHint="go"
              {...imeComposition(pairingComposing)}
              aria-invalid={pairingError || (error?.kind === "pairingFailed" && !pairing)}
              aria-describedby={!pairingError && showError && pairingProblem ? "connect-error" : "connect-pairing-hint"}
              onChange={(e) => {
                setEditingPairing(true);
                setPairingError(false);
                store.patchDraft({ pairing: codeDigits(e.currentTarget.value).slice(0, 6) });
              }} />
            {pairingError ? (
              <p className="field-error" id="connect-pairing-hint" role="alert">{t("connect.pairingLength")}</p>
            ) : !showError || !pairingProblem ? (
              <p className="field-hint" id="connect-pairing-hint">{t("connect.pairingHint")}</p>
            ) : null}
          </div>
        )}
        {showError && (
          <div className="alert bad" id="connect-error" role="alert">
            <IconWarn size={16} /><span className="alert-text">{problemText(error)}</span>
          </div>
        )}

        {mode === "extension" && <>
          <ResolutionFields />
          <ExtensionPositionPicker value={resolution.position} disabled={busy}
            onChange={(position) => store.patchDraft({ resolution: { ...resolution, position } })} />
        </>}
        {terminal ? (
          <div className="terminal-explainer"><IconInfo size={20} /><p>{t("connect.terminalTip")}</p></div>
        ) : (
          <div className="field quality-field">
            <div className="field-label">
              <span id="quality-title">{t("connect.quality")}</span>
              {!profiles && codec && <span className="codec-hint">{t("connect.prefer", { codec: CODEC_LABEL[codec] })}</span>}
            </div>
            {import.meta.env.VITE_RETE_PROFILES === "1" && profiles && (
              <ConnectionProfile profile={profile} lang={getLang()} disabled={busy || saving}
                canRestore={savedProfile?.source === "device"}
                onUseSaved={choice?.onUseSaved} />
            )}
            {(!profiles || profile?.source === "global") && <>
              <LiquidChoices className="presets" count={PRESETS.length} index={PRESETS.findIndex((p) => p.id === preset)}
                disabled={busy} aria-labelledby="quality-title">
                {PRESETS.map(({ id }) => (
                  <label key={id} title={presetDesc(id)}>
                    <input type="radio" name="quality" value={id} checked={preset === id}
                      onChange={() => {
                        store.patchDraft({ preset: id });
                        if (REDESIGN) saveConnectionChoice({ mode: store.get().draft.mode, preset: id });
                      }} />
                    <span>{presetName(id)}</span>
                  </label>
                ))}
              </LiquidChoices>
              <p className="field-hint" aria-live="polite"><span key={mode + preset}>
                {application ? t("connect.applicationTip") : mode === "viewOnly" ? t("connect.viewOnlyTip") : presetDesc(preset)}
              </span></p>
            </>}
          </div>
        )}

        <div className="card-actions">
          <button type="submit" className="connect-button" aria-busy={busy} disabled={busy || saving || !online || modePending || !modeAvailable || (profiles ? !profile : !terminal && !codec)}>
            {busy && <span className="spinner" />}
            <span>{t(busy ? "connect.busy" : terminal ? "connect.openTerminal" : application ? "apps.choose" : "connect.go")}</span>
            {!busy && <IconArrowRight size={20} strokeWidth={2} />}
          </button>
          {busy && <button type="button" className="ghost-btn large" onClick={cancelConnect}>{t("connect.cancel")}</button>}
        </div>
        {modePending && <p className="field-hint" role="status">{savedDeviceReason("modePending")}</p>}
        {!online && (
          <div className="server-note" role="status">
            <span>{serverProblem ? `${problemText(serverProblem)} · ${t("server.retrying")}` : t("connect.waitServer")}</span>
            <button type="button" className="text-btn" onClick={() => store.openSettings("server")}>{t("settings.server")}</button>
          </div>
        )}
      </form>
    </section>
  );
}
