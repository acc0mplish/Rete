// 跨组件的操作：连接、我的设备、重新打开关闭的会话、关闭窗口（先确认）、对本机的操作、全屏。
import { api, toProblem, type Codec, type HostAction, type QualitySettings, type SavedDevice } from "./api";
import { followsScreen, type ExtensionChoice } from "./connection-form";
import { resolveQuality } from "./connection-profile";
import { extensionChoice, matchingDesktop, viewOnlyPending } from "./saved-device-actions";
import * as devices from "./devices";
import { pageFullscreen } from "./keyboard-lock";
import { localScreen } from "./local-screen";
import { managedQuality } from "./managed-quality";
import { OS } from "./platform";
import { RemoteSession, type DesktopMode } from "./session";
import { bindConnectedProviders } from "./session-provider-entry.ts";
import { emptyDraft, selectedRelay, store, type Session } from "./store";
import { tabsEnabled } from "./tab-close";
import { tabLimitProblem, tabLimitReached } from "./tab-limit";
import type { TerminalSession } from "./terminal";
import { openLoadedTerminal, prepareManagedTerminal, rememberPersonalTerminal, unavailableTerminal, watchManagedOpen, type ManagedTerminalOpen } from "./terminal-open";
import { vaultRequest } from "./vault";

export { fmtCode } from "./devices";

/** 终端模块还在加载时也允许取消。每次尝试有独立标识，旧结果不能覆盖新草稿。 */
type Pending = { session?: Session; abandon?: () => void; managed?: boolean; vault?: boolean };
let pending: Pending | null = null;

/**
 * 怎么连：配对码（对方要求配对时；对方的身份变了、用户确认是重装之后也是重新配对，
 * 配对码认的就是对方，记着的旧公钥不作数，见 rete_proto::handshake 的"身份"）
 */
export interface OpenOptions {
  pairing?: string | null;
  /** 从已有会话开应用或重新打开标签时，沿用原服务器。 */
  server?: string;
  /** First pairing through the desktop credential vault (#115). Desktop opening flow only. */
  vault?: boolean;
}

function targetFor(opts: OpenOptions) {
  if (store.get().savingServers) return null;
  if (opts.server !== undefined) store.selectServer(opts.server);
  const { server, link } = selectedRelay(store.get());
  if (!server || !link || (opts.server !== undefined && opts.server !== server)) return null;
  return { server, link };
}

function initialQuality(server: string, fallback: QualitySettings, decoders: readonly Codec[]) {
  const policy = managedQuality(server);
  return policy ? resolveQuality({ fallback, decoders, policy, useSaved: false })?.quality ?? null : fallback;
}

function allowTabOpen(st: ReturnType<typeof store.get>, code: string, opts: OpenOptions, mode?: DesktopMode): boolean {
  const server = opts.server ?? st.selectedServer;
  if (st.savingServers || !server || !st.servers.some((relay) => relay.server === server)) return false;
  const existing = mode && matchingDesktop(st.sessions, { server, code }, mode);
  if (existing && existing.state !== "closed") return true;
  if (st.draft.busy || pending) return false;
  if (!tabLimitReached(st.sessions, !!existing)) return true;

  if (st.view !== "home") store.setView("home");
  store.patchDraft(opts.vault ? { error: tabLimitProblem(), resolutionError: false } : { error: tabLimitProblem(), pairing: "", resolutionError: false });
  return false;
}

/**
 * 连接控制码为 `code` 的电脑，在主页上显示进度和错误，连上后打开一个会话标签。
 * 已经有这台电脑的活动标签：切过去。已断开的标签从主页重新连接时按新会话处理。
 */
export async function openSession(code: string, settings: QualitySettings, opts: OpenOptions & { mode?: DesktopMode; extension?: ExtensionChoice } = {}): Promise<void> {
  const mode = opts.mode ?? "desktop";
  // Vault first pairing uses only the desktop flow: no other modes, extension, manual pairing, pin or resume.
  const vault = opts.vault === true;
  if (vault && (
    mode !== "desktop" || !opts.server || opts.pairing != null || opts.extension != null
  )) return;
  const pairing = opts.pairing ?? null;
  const limited = import.meta.env.VITE_RETE_TABS === "1" && tabsEnabled();
  if (import.meta.env.VITE_RETE_PROFILES === "1" && mode === "desktop") {
    const current = store.get();
    const server = opts.server ?? current.selectedServer;
    if (server) {
      const existing = matchingDesktop(current.sessions, { server, code }, mode);
      // Check before targetFor can switch relays, but allow focusing an active session.
      if ((!existing || existing.state === "closed") && !initialQuality(server, settings, current.decoders)) return;
    }
  }
  let target = limited ? null : targetFor(opts);
  if (!limited && !target) return;
  let st = store.get();
  if (limited && !allowTabOpen(st, code, opts, mode)) return;
  let extension = mode === "extension" ? opts.extension : undefined;
  if (mode === "extension" && !extension) {
    const draft = st.draft.resolution;
    const follow = followsScreen(draft);
    const screen = draft.local || follow ? await localScreen() : undefined;
    // 读系统显示器期间可能换了目标，或者已经从另一个入口发起连接。
    const current = store.get();
    if (current.draft !== st.draft || current.view !== st.view) return;
    if (limited) {
      if (current.selectedServer !== st.selectedServer || !allowTabOpen(current, code, opts, mode)) return;
      st = current;
    }
    extension = extensionChoice(draft, screen);
  }
  if (limited) {
    target = targetFor(opts);
    st = store.get();
  }
  if (!target) return;
  if (mode === "extension" && !extension) {
    // After correcting the resolution, connect to the device selected from the list. Never reuse another device's control or pairing code from the form.
    store.patchDraft({ code, pairing: pairing ?? "", mode, error: null, resolutionError: true });
    return;
  }
  const id = { server: target.server, code };
  if (viewOnlyPending(st.sessions, id, mode)) return;
  const dup = matchingDesktop(st.sessions, id, mode);
  if (dup && dup.state !== "closed") {
    store.setView(dup.id);
    return;
  }
  if (st.draft.busy) return;
  if (import.meta.env.VITE_RETE_PROFILES === "1" && mode === "desktop") {
    const quality = initialQuality(target.server, settings, store.get().decoders);
    if (!quality) return;
    settings = quality;
  }
  // 我的设备里有：带着上次的重连凭证连（对方不在线时等它上线，而不是报错），连上之前就显示它的名字；
  // 只认记着的对方公钥（带着配对码时认配对码，连上之后记下对方现在的公钥）
  const existing = st.devices.find((d) => devices.sameDevice(d, id));
  // Vault first pairing needs the exact untouched saved device: no recorded pin, resume token or auto privacy,
  // and no manual pairing typed for the same code. Reject before removing a tab or marking the draft busy.
  if (vault && (!existing
      || existing.hostKey != null
      || existing.resume != null
      || existing.autoPrivacy
      || (st.draft.code === code && st.draft.pairing !== ""))) return;
  // 从主页发起新连接，不沿用旧标签里临时切换的播放、被控端静音或防窥。标签内重连仍保留本次选择。
  if (dup) {
    if (st.parkedTabs.includes(dup) && dup.sid !== null) return;
    store.remove(dup.id);
    if (store.get().sessions.some((s) => s.id === dup.id)) return;
  }
  if (st.view !== "home") store.setView("home");
  store.patchDraft(vault ? { busy: true, error: null } : { code, pairing: pairing ?? "", busy: true, error: null, mode });
  const attempt: Pending = { vault };
  pending = attempt;
  let s: RemoteSession;
  try {
    s = new RemoteSession(target, code, settings, existing, pairing, mode, extension, vault);
    attempt.session = s;
    await s.open();
  } catch (e) {
    if (pending === attempt) failConnect(e);
    return;
  }
  if (pending !== attempt) return;
  pending = null;
  store.add(s);
  // Session providers wait for hello (qualityConnection ready) before binding; if sid has arrived but hello has not,
  // subscribe to the session and wait; if the identity or connection changes, abandon this wait, and bind only once after the first readiness.
  let providerWait: { sid: number; epoch: RemoteSession["transportEpoch"]; stop: () => void } | null = null;
  const stopProviderWait = () => {
    const wait = providerWait;
    providerWait = null;
    if (!wait) return;
    try { wait.stop(); } catch { /* Failure to release does not affect later steps */ }
  };
  const bindProviders = (session: RemoteSession) => {
    const link = target.link;
    let providers: unknown;
    try { providers = link.sessionProviders; } catch { return; }
    if (!providers) return;
    // hello being ready is not enough: do not bind while the view-control state is undetermined (viewOnlyLocked is still null) or while waiting for / in view-only mode.
    const ready = () =>
      session.qualityConnection != null &&
      session.viewOnlyLocked === false &&
      !session.viewOnlyPending &&
      !session.viewOnly;
    const bind = () => {
      if (session.state === "closed" || session.closedReason != null) return;
      try { bindConnectedProviders(session, link); } catch { /* Failure to read providers does not affect the session */ }
    };
    if (ready()) {
      stopProviderWait();
      bind();
      return;
    }
    if (session.sid == null) return;
    if (providerWait && providerWait.sid === session.sid && providerWait.epoch === session.transportEpoch) return;
    stopProviderWait();
    const sid = session.sid;
    const epoch = session.transportEpoch;
    const wait = { sid, epoch, stop: () => {} };
    const check = () => {
      if (providerWait !== wait) return;
      if (session.sid !== sid || session.transportEpoch !== epoch ||
          session.state === "closed" || session.closedReason != null) {
        stopProviderWait();
        return;
      }
      if (!ready()) return;
      stopProviderWait();
      bind();
    };
    try {
      const off = session.subscribe(check);
      if (typeof off !== "function") return;
      wait.stop = off;
      providerWait = wait;
      check();
    } catch { /* On subscribe failure, leave no wait behind */ }
  };
  bindProviders(s);
  // 等对方上线的会话在连上时再记。
  if (s.sid !== null) rememberSession(s);
  s.onConnected = (session) => {
    session.onInputSettingsChange = rememberInputSettings(session);
    rememberSession(session);
    bindProviders(session);
  };
  s.onSettingsChange = rememberQuality;
  s.onInputSettingsChange = rememberInputSettings(s);
  s.onDisplaySettingsChange = (patch) => setDevices(devices.patchDevice(store.get().devices, s, patch));
}

export async function openTerminal(code: string, opts: OpenOptions = {}, stillCurrent?: () => boolean): Promise<void> {
  await connectTerminal(code, opts, stillCurrent);
}
// The internal owner receives a disposable session outside personal tab history.
export function openManagedTerminal(request: ManagedTerminalOpen): Promise<TerminalSession | undefined> {
  return connectTerminal(request.code, { server: request.server }, undefined, request);
}
async function connectTerminal(code: string, opts: OpenOptions, stillCurrent?: () => boolean, request?: ManagedTerminalOpen): Promise<TerminalSession | undefined> {
  const st = store.get();
  if (st.draft.busy || pending) return;
  if (import.meta.env.VITE_RETE_TABS === "1" && tabsEnabled() && !allowTabOpen(st, code, opts)) return;
  const target = request ? selectedRelay(st) : targetFor(opts);
  if (!target?.link || !target.server || (request && target.server !== opts.server)) return;
  const { server, link } = target;
  const attempt: Pending = { managed: !!request };
  const current = () => pending === attempt && (stillCurrent?.() ?? true);
  pending = attempt;
  if (!request && st.view !== "home") store.setView("home");
  store.patchDraft(request ? { busy: true, error: null } :
    { code, pairing: opts.pairing ?? "", busy: true, error: null, mode: "terminal" });
  const watch = request && watchManagedOpen({ server, link }, () => {
    if (pending === attempt) failConnect(unavailableTerminal);
  });
  try {
    if (pending !== attempt) return;
    if (request && (!request.assignment || typeof request.stillCurrent !== "function")) throw unavailableTerminal;
    const callerCurrent = request?.stillCurrent;
    const managed = request && watch && prepareManagedTerminal(request.assignment,
      () => callerCurrent?.() === true && watch.current());
    if (managed) attempt.abandon = managed.end;
    const saved = request ? undefined : st.devices.find((d) => devices.sameDevice(d, { server, code }));
    const s = await openLoadedTerminal({ server, link }, code, {
      saved, pairing: request ? undefined : opts.pairing, stillCurrent: current,
    }, (session) => { attempt.session = session; }, managed);
    if (pending !== attempt) return;
    if (!s) {
      cancelConnect();
      return undefined;
    }
    if (managed && (!managed.permits() || s.termState !== "open" || s.state !== "live")) throw unavailableTerminal;
    if (pending !== attempt) return;
    watch?.finish();
    pending = null;
    if (request) store.patchDraft({ busy: false });
    else {
      store.add(s);
      rememberPersonalTerminal(s, setDevices);
    }
    return s;
  } catch (e) {
    if (pending === attempt) failConnect(request ? unavailableTerminal : e);
    return undefined;
  } finally {
    watch?.stop();
  }
}
function failConnect(e: unknown) { clearConnect(toProblem(e)); }
function clearConnect(error: ReturnType<typeof toProblem> | null) {
  const attempt = pending;
  if (!attempt) return;
  pending = null;
  if (attempt.session) attempt.session.dispose();
  else attempt.abandon?.();
  store.patchDraft(attempt.managed || attempt.vault ? { busy: false, error } : { busy: false, error, pairing: "" });
}

/** 放弃主页上正在进行的连接 */
export function cancelConnect() {
  if (pending?.session?.kind === "desktop" && pending.session.vault) void vaultRequest({ action: "cancel" }).catch(() => {});
  clearConnect(null);
}

/** 关闭标签：会话标签 = 断开连接（主页、多屏总览不能关） */
export function closeTab(view: string) {
  if (view === "settings") store.closeSettings();
  else if (view !== "home" && view !== "grid") store.remove(view);
}

/** 重新打开最近关闭的会话（Ctrl+Shift+T） */
export function reopenLast() {
  const r = store.get().recent[0];
  if (!r) return;
  if (r.settings && r.mode !== "terminal") void openSession(r.code, r.settings, { server: r.server, mode: r.mode, extension: r.extension });
  else void openTerminal(r.code, { server: r.server });
}

// ── 本机 ──

/** 对本机（被控端）和 Rete 本身的操作（桌面版） */
export function hostAction(action: HostAction) {
  void api.host?.run(action).catch((e) => console.warn("the action failed", action, e));
}

// ── 我的设备 ──

/** 读出保存的设备（打开控制台时） */
export async function loadDevices() {
  const list = await api.loadDevices().catch((e) => {
    console.warn("can't load the saved devices", e);
    return null;
  });
  // 读的时候控制台里可能已经记下了新连上的（很少见）：合在一起
  const now = store.get().devices;
  const merged = list ? devices.mergeLoadedDevices(now, list) : now;
  store.setDevices(merged.slice(0, devices.MAX_DEVICES), list !== null);
  if (list && now.length > 0) saveDevices();
}

/** 保存：一次只存一份，存的时候取最新的列表（连续几次变化只存最后一次，也不会旧的盖掉新的） */
let saving: Promise<void> = Promise.resolve();
let dirty = false;
/** 还没存完的次数 */
let unsaved = 0;

function saveDevices() {
  if (!store.get().devicesSaved) return;
  dirty = true;
  unsaved++;
  saving = saving.then(async () => {
    try {
      if (!dirty) return;
      dirty = false;
      await api.saveDevices(devices.storageDevices(store.get().devices));
      store.setDevicesSaveFailed(false);
    } catch (e) {
      console.warn("can't save the devices", e);
      store.setDevicesSaveFailed(true);
    } finally {
      unsaved--;
    }
  });
}

function setDevices(list: SavedDevice[]) {
  if (list === store.get().devices) return;
  store.setDevices(list);
  saveDevices();
}

/** 连上了：记下这台电脑（名字、系统、重连凭证、画质、鼠标模式、时间） */
export function rememberSession(s: RemoteSession) {
  // Vault first pairing never persists the returned pin (host key) or resume token.
  if (s.vault) return;
  const seen = {
    server: s.server,
    code: s.code,
    name: s.hostName,
    os: s.hostOs,
    resume: s.resumeToken,
    quality: import.meta.env.VITE_RETE_PROFILES === "1" && s.initialMode === "desktop" && managedQuality(s.server)
      ? null : s.settings,
    hostKey: s.hostKey,
    mouse: s.mode === "desktop" ? s.mouseMode : undefined,
    swapCtrlCommand: s.swapCtrlCommand,
  };
  setDevices(devices.remember(store.get().devices, seen, Date.now()));
}

/** 画质改了：下次用同样的画质连（只更新已经记下的） */
function rememberQuality(s: RemoteSession) {
  if (import.meta.env.VITE_RETE_PROFILES === "1" && s.initialMode === "desktop" && managedQuality(s.server)) return;
  setDevices(devices.patchDevice(store.get().devices, s, { quality: s.settings }));
}

/** 输入偏好按设备记住（只更新已经记下的） */
function rememberInputSettings(s: RemoteSession) {
  return devices.inputSettingsHandler(
    s,
    import.meta.env.VITE_RETE_MODIFIER === "1",
    () => store.get().devices,
    (list) => store.setDevices(list),
    setDevices,
  );
}

export const renameDevice = (id: devices.DeviceId, name: string) =>
  setDevices(devices.renameDevice(store.get().devices, id, name));
export const setAutoPrivacy = (id: devices.DeviceId, autoPrivacy: boolean) =>
  setDevices(devices.patchDevice(store.get().devices, id, { autoPrivacy }));
export const setAutoHostMute = (id: devices.DeviceId, autoHostMute: boolean) =>
  setDevices(devices.patchDevice(store.get().devices, id, { autoHostMute }));
export const forgetDevice = (id: devices.DeviceId) => setDevices(devices.forgetDevice(store.get().devices, id));
export const restoreDevice = (d: SavedDevice) => setDevices(devices.restoreDevice(store.get().devices, d));

/** 临时 WebView 关闭后，尚未发给托盘的选择和正在转换的图片都会丢失。 */
const appearanceSaves = new Set<Promise<void>>();
export function trackAppearanceSave(task: Promise<void>) {
  appearanceSaves.add(task);
  const done = () => appearanceSaves.delete(task);
  void task.then(done, done);
}

/** 关闭前等待设备列表和外观写入。大图转换多留一点时间，但存储异常不能一直拦住关窗。 */
const preferencesSaved = () => Promise.race([
  Promise.allSettled([saving, ...appearanceSaves]),
  new Promise((r) => setTimeout(r, appearanceSaves.size ? 5000 : 1500)),
]);

/** 键盘回到当前会话的远程画面（关掉主菜单之后等） */
export function focusActive() {
  const st = store.get();
  st.sessions.find((s) => s.id === st.view)?.focus();
}

/** 清空输入，保留连接方式和画质。 */
export function resetDraft() {
  const { preset, mode, resolution } = store.get().draft;
  store.patchDraft({ ...emptyDraft(), preset, mode, resolution });
}

// ── 关闭窗口 ──

/** 还连着（或者在等、在重连）的会话数：为 0 时关闭窗口不会丢掉什么，不用问 */
const activeSessions = () => store.get().sessions.filter((s) => s.state !== "closed").length;

/**
 * 窗口要关闭了（标题栏的关闭按钮、任务栏、Alt+F4、macOS 的红灯，见 App 里的 onCloseRequested）：
 * 关闭窗口 = 断开所有会话（本机的被控端不受影响，一直在托盘里运行），有会话时先问一下。返回 true 表示直接关
 */
export function allowClose(): boolean {
  const n = activeSessions();
  if (n > 0) {
    store.setConfirm({ kind: "close", sessions: n });
    return false;
  }
  if (unsaved > 0 || appearanceSaves.size > 0) {
    void preferencesSaved().then(() => api.frame?.destroy());
    return false;
  }
  return true;
}

/** 用户确认之后关闭窗口 */
export async function closeWindow() {
  store.setConfirm(null);
  await preferencesSaved();
  await api.frame?.destroy();
}

/** 用户确认之后退出 Rete（被控端也停下） */
export async function quitApp() {
  store.setConfirm(null);
  await preferencesSaved();
  hostAction({ cmd: "quit" });
}

// ── 全屏 ──

// macOS 桌面版只用窗口全屏：WKWebView 不支持键盘锁定，网页全屏没有用处，
// 而且 WebKit 会把网页挪进它自己的全屏窗口，再加上窗口全屏就成了两个全屏空间
const WEB_FULLSCREEN = !(api.frame && OS === "mac");

/** 进入 / 退出全屏（网页全屏 + 键盘锁定 + 窗口全屏）。可以重复调用 */
export async function applyFullscreen(on: boolean) {
  if (WEB_FULLSCREEN) await pageFullscreen(document).setImmersive(on);
  await api.setWindowFullscreen(on).catch(() => {});
}

export async function toggleFullscreen() {
  const next = !store.get().immersive;
  store.setImmersive(next);
  await applyFullscreen(next);
}

